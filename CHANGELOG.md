# Changelog

What's new in ps5upload, written for humans.

---

## Unreleased

- **An add-on moves to Installed as soon as it installs, and a game's Add-ons tab finds its packages faster.** After an install the row went back to **Install** for 20-40 s, until the tab's own read of the PS5 came back. It now moves to **Installed on this PS5** as soon as the install is confirmed on the console (an update shows as installed the same way). The Add-ons and Updates tabs now look on the PS5's drives for that game's packages only, and skip hidden folders (`.Trashes`, `.Spotlight-V100`) and game folders, which hold none; the scan in **Upload & Install** still goes into every folder. A tab scans the first time it opens for a game; after that it uses that scan, and **Check the PS5's drives** scans again. Not tested on a PS5 yet.
- **Host in PS5Upload Play starts the helper through Payload Manager too (#1168).** When the PS5Upload helper isn't running and the payload loader doesn't answer, but Payload Manager does, **Host** now starts the helper through Payload Manager, as **Send helper** on the Connection screen already did. The same safety rules apply: once per press, never right after another send, never over a running helper. You only see "no payload loader answers" when neither answers. Not tested on a PS5 yet.
- **The engine's settings folder no longer shows in the file picker (#1182).** In Docker, the engine keeps its settings in `/data/.ps5upload`, and that folder showed up when you picked files to upload or convert. The picker now leaves out that one folder; everything else in `/data`, other hidden folders included, shows as before. Nothing moves, so existing setups keep working. Checked in unit tests only.
- **Long names no longer turn into one letter per line in Minion (#1096).** In a game's library page on the TV, a package with many buttons squeezed its name and path into a column one letter wide. The buttons now move under the text when they don't fit beside it. Not tested on a PS5 yet.
- **An old install error no longer sticks to a Minion card (#1096).** A red "Failed: …" line from an earlier install stayed on the package for good, even after reopening the page. It now goes away once the PS5 has that version (or a newer one) installed, and the line has a **Dismiss** button to remove it yourself. Not tested on a PS5 yet.
- **Minion says Reinstall for what is already installed (#1096).** In a game's library page, a game, update or add-on package whose exact version is already on the PS5 now says **Reinstall** instead of **Install**. For the game itself this reinstalls it as a newer version would: the installed copy is removed first, saves are kept. Not tested on a PS5 yet.
- **Homebrew apps stay in the Minion library with the PS4 or PS5 filter on (#1096).** A homebrew app whose title id is not a usual PS4 or PS5 one (for example ALEM00001) disappeared from the library as soon as PS4 or PS5 was picked. Such apps, and anything else whose platform is not known, now show under both. Not tested on a PS5 yet.
- **Minion no longer sees an M.2 game twice (#1096).** For a game installed on the M.2 drive, the PS5 page listed the installed game itself as a second copy and offered to delete one. The scan of the PS5's drives now passes over the folders where the PS5 keeps installed games. Not tested on a PS5 yet.

## 13.1.20

- **A game's Add-ons and Updates tabs follow the install.** After **Install** on a package from your computer or the PS5's drive, the row kept its **Install** button while the package installed, and stayed under **Not installed** afterwards until the page was reloaded. The row now says **Queued**, then **Installing…**, whichever screen started the install, and when it is done the tab reads the PS5 again, so the add-on moves to **Installed on this PS5** (and an update shows as installed). Checked in unit tests only. Not tested on a PS5 yet.
- **Name on the PS5 for games on a network share (#1140).** On the Minion page, **Install** from the **Library** for a fake PS5 package on a network share now lets you change the name the game shows on the PS5, as it already could for packages on the console. The console installs the game with the new name; the package file on the share is not changed. If the new name can't be used, the game installs with its own name and the queue says why. Not tested on a PS5 yet.
- **Your own Play Rooms address has a Rooms page and Play on my PS5 / PS4 (#1166).** If you run your own hub, `/rooms/` on its address now lists your hub's public rooms and opens them on your own join page. **Play on my PS5 / PS4** on your own join page now finds the console and sends the room through your hub, without the website, when the console's PS5Upload Play uses your hub too (SELF_HOSTING.md). Not tested with two consoles yet.
- **Host a room in PS5Upload Play without starting the helper first (#1168).** When you press Host and the PS5Upload helper isn't running, PS5Upload now starts it for you (the screen says "Starting the PS5Upload helper…") and then opens the room. It only does this when the PS5 clearly has no helper and its payload loader answers, tries once, and never replaces a helper that is running; otherwise you get a plain message saying what to do. Not tested on a PS5 yet.
- **Download files from the PS5 in the web page.** In Files, the web page (for example the Docker engine) now has **Download** on each file: your browser saves it on the device you are using, with its own progress and resume. Not tested with a PS5 yet.
- **Checksums in Files in the web page.** **CRC32 checksum** and **Verify (BLAKE3)** are now on files in the web page too; the PS5 works them out, as in the desktop app.
- **Upload & install in the web page.** Install Package in the web page now has **Upload & install**: pick one or more packages on the server (the computer the engine runs on) and they are copied to the PS5 and installed, as in the desktop app. Not tested with a PS5 yet.
- **Game names and covers in the web page.** Game details, the upload queue and other places that look a game up online now show its name and cover in the web page too, not only in the desktop app.
- **Save Data in the web page says what works there.** It said backups need the desktop app; it now says you can save a game's saves as a file on your device or load one back with **Copy to…**, and that only USB backups need the desktop app.
- **Payload playlists in the web page.** Payloads › Send payload in the web page now has playlists, as in the desktop app: steps are payload files on the server, and the playlists and the auto-run choice are kept in your browser. Not tested with a PS5 yet.
- **Files can open your other drives on Windows (#1173).** In the two-window view, the computer side now has a **Storage** list with every drive Windows can read (D:, USB drives, mapped drives), not only C:. The app on Mac and Linux is unchanged. Not tested on a Windows PC yet.
- **Double-click a payload in Files to run it (#1173).** Double-clicking a .elf or .bin on the PS5 asks first, then sends it to the PS5's payload loader, like **Load payload**. The PS5Upload helper is never sent this way: use Connection for it. Not tested on a PS5 yet.

## 13.1.19

- **Close room in PS5Upload Play works with friends still in, and ends Remote Play (#1169).** On the PS5, **Close room** did nothing while friends were connected; after you confirm, it now closes the room for everyone. Remote Play that PS5Upload Play started for the room now ends with it (a stream someone watches in the app keeps running). Not tested on a PS5 yet.

## 13.1.18

- **Tailscale connects again when your tailnet has an exit node (#1055).** With an exit node on the tailnet, the PS5's Tailscale could send the app's traffic to the exit node instead of to your phone or computer, so connecting from outside your home failed while it worked at home. Traffic now goes to the device it is meant for. Thanks to the reporters who found the cause. Not tested over Tailscale on a PS5 yet.
- **No elfldr swap while a game is running.** A few seconds after the helper starts, the app replaces the PS5's elfldr with a fixed copy. It now leaves elfldr alone while a game is open, after a report of a PS5 that powered off when PS5Upload was started after a game. Not tested on a PS5 yet.
- **Install from USB marks installed packages reliably.** When the list was scanned twice quickly, one package could miss its details and never show **Installed**. Fixed.
- **More of the app in the web page (Docker).** The web page now has the **Shell**, **Heal home-screen metadata** on a game, **Send payload** in the search box, and Suspend/Resume reading the PS5's app list like the app does. Its loader error messages no longer tell you to change phone or Mac permissions, which only matter in the app.
- **No phone Local Network hint in the web page.** When the web page (for example from Docker on a NAS) could not reach the PS5, it could tell you to turn on Local Network in iPhone or Mac settings, which has nothing to do with it there. It now shows only the error.

## 13.1.17

- **Newest first in the file picker (#1159).** When you choose files or folders on your phone or computer, a button at the top switches between **A to Z** and **Newest first**, so what you just downloaded is at the top. Folders stay above files. The app remembers your choice.
- **Updating the helper waits until the old one is really gone (#903).** The app sent the new helper 3 seconds after the old one closed its connection, but the old one could still be stopping for a few seconds more, and once a PS5 Pro crashed in that moment. The helper now keeps a small port open until its very end, and the app waits for it to close. Helpers from before this version give no such sign, so the app waits 15 seconds for them. Tested on a PS5 Pro, FW 13.60 (from 13.1.16, and from this version to itself).
- **The Saves page shows when a PS4 save last changed.** A PS4 game's save could still show an old date (the date of its small key file) after the game saved; the page now shows the newest time of the save's files, the same time automatic backups go by. Automatic backups run every few minutes and wait about 3 minutes after a game saves, so a new backup can take up to about 15 minutes to appear. Not tested on a PS5 yet.
- **A PS4 game dumped with its update installed is a game, not an update.** The dump took the update's game info, so the Workshop called the whole game "a PS4 update" and asked for a game to merge it into. New dumps now say they are a game, at the update's version. For a dump made before, tick **This is the whole game (dumped with its update installed)** under the update note, and it becomes a PS4 package of the game. Not tested on a PS5 yet. Not tested on a PS4 game dump yet.
- **Leave out the backport when your PS5 doesn't need it.** A game's backport libraries (its `fakelib/` folder) can stop saving from working on a PS5 new enough to run the game on its own (error CE-107098-5). The Workshop now offers **Leave out the backport (fakelib/)** for packages too, and turns it on by itself when the connected PS5's firmware is at or above what the game needs. Not tested on a PS5 yet.

## 13.1.16

- **PS5Upload Play on the PS4 closes without an error after a room.** Closing Play from the PS4's menu after joining a room showed error CE-34878-0. Play now tells the PS4 regularly that its graphics work is done, which the PS4 expects from an app that decoded video. Tested on a PS4 Pro: closing mid-stream is clean now.
- **Leave room ends the stream right away.** The video decoder stayed busy and the menu sounds stayed off after **Leave room** until the host closed the room. PS4 and PS5.
- **Friends playing over the internet keep their sound in time.** One lost sound packet could push a friend's sound timing far ahead. Late sound is now dropped instead.
- **Copying from the PS5 to a network share no longer loses a file whose name differs only in capital letters.** Two files like `Data.bin` and `data.bin` used to end up as one on shares that ignore case; the copy now stops first and says which two names clash.
- **Stop during an install keeps track of the PS5's install.** If the PS5 kept installing after **Stop**, the next install now waits for it openly instead of silently.
- **Installs wait while a restore is running on the same PS5.** A queued install could start while a restore was finishing and make the rest of a batch restore fail as busy.
- **Save backups survive a power cut.** Backups and settings are written to disk completely before they replace the old ones.
- **Helper stops more safely.** Stopping or replacing the helper waits for a game launch it is in the middle of; a failed payload send can no longer leave the PS5 running a cut-off file; and the USB network adapter's helper is stopped before it is started again. Tested on a PS5 Pro: the helper replaced one second into a game launch, and the console stayed up. The USB adapter part is not tested on a PS5 yet.
- **FTP uploads no longer hold up other jobs on the same server.** A download, inspect or restore on that server used to sit at "running" until the upload ended.
- **Damaged settings or history files no longer break the app.** A damaged file is kept beside it as `.bad` and the app starts that part fresh.
- **Delete an add-on from the PS5 on the game page.** In a game's Add-ons tab, an installed add-on's **⋯** menu has **Delete from PS5**. After a confirmation, the PS5 removes it the way Settings › Storage does, and the row leaves **Installed on this PS5**. Its package files are not touched, so it installs again from them. The item shows only when the helper on the console can do it (this release's helper or newer). Tested on a PS5 Slim on firmware 12.60: an add-on was deleted, the system no longer listed it as installed, and it was installed again from its package. Also tested on a PS5 Pro on firmware 13.60: the add-on was gone in under a second, the game still started, and the add-on installed again from its package.
- **A console's code can't be taken over by someone who saw it on the TV.** The rooms server now keeps a console code with the console that showed it, so a phone that types the code always reaches that console. Nothing changes for you.
- **App fixes.** After switching consoles, **Install from USB** and **Cheats** no longer show the previous PS5's items; **Install and restart** and **Upload now** can't run twice from a double click; the QR scanner always turns the camera off; **Refresh** no longer loses package titles.

---

## 13.1.15

- **Room codes on a self-hosted join page (#1150).** With your own hub, friends can type a room's code on your own join page, as on the website, instead of needing a full invite link. The hub built into the engine needs nothing new; with a standalone hub, put a small `hub.json` beside the pages (see SELF_HOSTING.md). The website and the public hub work as before. Tested on this computer with the built-in hub; not with a friend over the internet yet.

## 13.1.14

- **Friends can join over the internet from a Windows PC that also has WSL or Hyper-V (#1146).** The connection check and the router asks went out on the virtual adapter instead of the real network card, so nothing answered and friends on other networks never got in. PS5Upload now uses the address Windows reaches the internet with. Confirmed by the reporter with the virtual adapter turned off; the fix itself is not tested on a PC with WSL yet.
- **PS5Upload Play PS4 closes cleanly from its home screen.** Closing the app from the PS4's menu showed CE-34878-0 every time: it held the PS4's video decoder from the start. It now takes the decoder only while a stream plays, so closing it from its own home screen no longer shows the error (tested on a PS4 Pro). Closing it while a stream plays can still show it; that is next. PS5Upload Play on the PS5 now takes its decoder the same way (not tested on a PS5 yet).
- **Leave room works again in PS5Upload Play.** Since 13.1.12 the Room menu's cursor stopped on **Rules & responsibility** and could not reach **Leave room**. Not tested on a console yet.
- **The Room menu and chat show in full in PS5Upload Play.** On a PS5 or PS4 joining a room, the Room menu (TOUCHPAD + □), chat (TOUCHPAD + △) and the controller cards were cut off at the middle of the screen, hiding the lower quick messages and every setting below them. They now use the whole screen. Tested on a PS4 Pro.
- **Games Kraken Mount 0.4.2 or later mounts from a disk image are playable (#1148).** They showed "Needs SMP" with Play turned off, and the library warned that Kraken Mount can't mount disk images. Newer Kraken Mount mounts them itself, so the warning and the block are gone while it runs. Not tested on a PS5 yet.
- **A game's Add-ons tab shows the add-ons installed on the PS5.** The tab listed only packages staged for an install, so a game with every add-on installed looked like it had none. It now starts with **Installed on this PS5**: each add-on by its own name (from its package on the console), its label and size, and the drive when it is on an extended one, or "No add-ons installed on this PS5." Staged packages and the add-ons on your drives that the PS5 doesn't have yet follow, as before. The names were checked on a PS5 with 7 add-ons of one game; the tab itself only in the browser tests.
- **A game's Add-ons and Updates tabs show every package file for it, once.** The tabs used to list only packages staged in PS5Upload's library and, apart from that, the ones on your computer's drives the PS5 lacked; a package on the PS5's own USB or extended drive showed only in Upload & Install. Now each add-on is one row, under **Installed on this PS5** or **Not installed**, with where its package is ("package on: PS5 drive, this computer"). **Install** takes the nearest newest file, and the **⋯** menu installs or reinstalls from any of them. The Updates tab lists each update version found and says which one the PS5 has and which are older. The PS5's drives are checked when the tab opens only while "scan automatically" is on in Upload & Install; otherwise **Check the PS5's drives** does it. Checked on the package data of a PS5 with 7 add-ons of one game on its USB drive and on the computer; the tabs themselves only in the browser tests.
- **Install buttons say when the PS5 already has the package.** A game's Overview and **Upload & Install › Install from USB / external drive** offered **Install** on every package, installed or not. Now a package the PS5 already has (the game, the same update version, or the add-on) is marked **Installed**, and an older update than the PS5's **Older than installed**; its Install becomes **Reinstall** (in the copy's menu on the Overview). On the USB list, PS5Upload reads each title's installed version and add-ons, one title at a time, and reads it again after an install. Checked on the 23 packages on a PS5's USB drive (4 games, 20 add-ons, an app update): all came out as installed, as they are; the screens themselves only in the browser tests.
- **A returning player can get the guest user left on the PS5.** In a room, a player who comes back is given a Quick Play guest still signed in on the PS5 even after PS5Upload was restarted, instead of being sent to the picker. If they still get the picker, the log now lists each signed-in user and why it isn't free. Not tested on a PS5 yet.
- **Install from a link says when the link's server stops answering (#1154).** When a streamed link install fails because the download server refused part of the file, the message now says so and where, instead of only the PS5's code. Not tested on a PS5 yet.
- **Help: let friends play your PS5 from anywhere.** A new FAQ answer walks through sharing a PS5 over Tailscale so each friend plays it with PS5Upload from their own Wi-Fi or mobile data, with their own user.

## 13.1.13

- **PS5Upload Play closes without an error.** Closing PS5Upload Play PS4 from the PS4's menu showed CE-34878-0 every time; the PS5 and PS4 apps now end cleanly when the console closes them, and **Close PS5Upload Play** no longer leaves a frozen screen if the console is slow to close it. Not tested on a PS5 yet.
- **Host a room from the TV and talk.** In PS5Upload Play, **My room** now has **My mic**, **How I talk** and each person's volume and mute, so the host hears the room and talks to it from the TV. TOUCHPAD + L1 turns the mic on or off and holding TOUCHPAD + R1 talks, as in a game. It works while PS5Upload Play is open: a game started on that PS5 closes the app. If the host's mic is on in PS5Upload on the computer too, the one turned on last is heard. Not tested on a PS5 yet.
- **Players get a free PS5 user by themselves.** When a player's turn comes and the PS5 has a free user signed in (a user without a PlayStation account, or a Quick Play guest an earlier player left), PS5Upload gives it to them at once, with no picker on the TV. Their card says "plays as User1 (given automatically)", and you can still take it back or give them another user. Your own user and users with a PlayStation account are never given this way. Not tested on a PS5 yet.
- **Picking your profile on the PS5 can no longer end your game.** On the PS5's "Who's using this controller?", the cursor starts on your profile, and picking it stops Remote Play for everyone. Now a player's ✕ there never reaches the PS5: they are told to move to Add User › Play quickly, or another user, first. Not tested on a PS5 yet.
- **Players see the rule while they pick.** On the join page, phones and PS5Upload Play, a slim line at the top says never to pick the host's profile and to choose Add User › Play quickly. The controls card no longer covers the PS5's picker, and it now says the same rule. Not tested on a PS5 or PS4 yet.
- **Restart with the same settings.** If your stream stops while a room is open, PS5Upload no longer starts it again by itself. It tells you why (for example, a player picked your profile) and offers **Restart with the same settings**: the same console, user and picture, and the same room with the same code, so players can come back. **Close room** ends it. Players see "The host's stream stopped. Waiting for the host…". Not tested on a PS5 yet.
- **Type a room code on the QR code page.** The page your phone opens from the QR code in PS5Upload Play now lets you type a room code (and password) and sends it to that console, which joins like its own Enter a room code. You can still paste an invite link. The QR code's text on the TV now says what it does. An older PS5Upload Play on the console asks you to update it. Not tested on a PS5 or PS4 yet.
- **Play on my PS5 / PS4 in the PS5Upload app.** An invite opened in the app now offers it too, as on the website. Not tested on a phone yet.
- **"How do you want to play?"** A room link or QR code opened in a browser now asks first: **Open in the PS5Upload app** (with a link to download it), **Play in this browser**, **Play on my PS5 / PS4**, or **Watch** when the room takes viewers. Join on the website's Rooms page opens the same choice. The app's own join screen offers the same, without "Open in the app". Your host's invite panel now says: "Friends scan this with their phone, then pick how they want to play." Not tested on a phone yet.
- **Send a room to your PS5 or PS4 with a short code.** PS5Upload Play's home screen now shows a code like `7KM-29P` next to its QR code. After **Play on my PS5 / PS4**, type it on your phone (and the room's password, if it has one) and the console joins. Each code works once and changes every 30 minutes. The password goes to the console sealed, so the invite service can't read it. Scanning the QR code still works, and its phone page now stays usable for 30 minutes (it said 5). Not tested on a PS5 or PS4 yet.
- **The log says how long the PS5 prepared a Stream & install, and why.** When the PS5 accepts a streamed package, the log now says how long it took, how much it read meanwhile, and whether the time went to this computer reading the package or to the PS5 taking it in, with its pauses counted. This helps with bug reports about a slow start (#1098). Not tested on a PS5 yet.
- **Name on the PS5 on the Minion page.** When you install a fake PS5 package from the Library or from Files, you can now change the name the game shows on the PS5, like Upload & Install › Name on the PS5 in the app. The field starts with the package's own name, and one tap fills in a clean version of the file name or the folder name (without the title ID, version or region tags). The name is changed in the package file itself just before the install. A package on a network share or a read-only drive keeps its name, and the dialog says so and installs it as it is. (#1140) Not tested on a PS5 yet.

## 13.1.12

- **Automatic save backups catch PS4 saves again.** When a PS4 game saved on the PS5, the save still looked unchanged to PS5Upload, so it was not backed up again. A PS4 save now counts as changed when any of its files is newer, and the backup waits until the newest of them has been left alone for a few minutes. Each PS4 save is backed up once more after you update. Thanks to Traveler98008 for the report. Not tested on a PS5 yet.
- **A viewer's phone no longer says "Waiting for the picture…" over a working picture.** On a phone or browser that watches over the internet, the line stayed in the middle of the screen although the game showed fine. Not tested on every browser yet.
- **Players choose Quick Play on the PS5, so you no longer need a user per friend.** When a player joins, they choose **Quick Play** on the PS5's own "Who's using this controller?" picker: on the join page they press the PS button (on a phone, the on-screen one); in PS5Upload Play they hold **OPTIONS + TOUCHPAD** to press PS. Only one player picks at a time; the others wait a few seconds for their turn. Creating a room now needs only Remote Play set up and you in front of the PS5. Not tested on a PS5 yet.
- **Your own profile is protected in a room.** If a player picks your profile on the picker, PS5Upload puts their controller back at once so the picker shows again, and tells them to choose Quick Play. The same goes for a user another player is already using. After 3 such picks in 10 minutes their controller stays off until you give it back. If Remote Play stops because of such a pick, the room stays open and the stream starts again by itself. Not tested on a PS5 yet.
- **Players keep their user.** A player who comes back, or gets their controller back, plays as the same user again without the picker. A Quick Play guest left signed in by an earlier player goes to the next player by itself. If the PS5 already has 4 users signed in, the room says so. Not tested on a PS5 yet.
- **A room takes up to 16 viewers** (was 4). The Viewers setting says about how much of your upload each viewer uses; for a bigger audience, use Go live.
- **Take back controller and Give controller back.** On a player's card, **Take back controller** leaves them in the room to watch, and **Give controller back** returns it. **Take back all controllers** is in the room menu. Not tested on a PS5 yet.
- **Giving a player a PS5 user is now optional.** Want a friend's saves to stay with one user? **Give a PS5 user instead** on their card still lets you choose one of the PS5's users for them. Not tested on a PS5 yet.
- **PS5Upload Play shows its controller shortcuts clearly.** When the PS5 asks who you are, a card says to hold **OPTIONS + TOUCHPAD** to press PS and then choose Quick Play. The first time you join, a card lists the shortcuts, and the Room menu shows them at the top and under **Controller help**. Not tested on a PS5 yet.
- **Converted games that stayed on a black screen after starting should now play (#1122).** A game with no PlayGo chunk list of its own (Uncharted: Legacy of Thieves Collection was one) got a package with a single chunk. Packages of games now have at least 100 chunks, each with a small placeholder, as official packages are laid out; a game that asks for more still gets them. This adds about 100 MB to each package. Thanks to trocololo. Not tested on a PS5 yet.
- **Every PS5Upload Play shortcut is TOUCHPAD + one button.** TOUCHPAD + △ opens chat, TOUCHPAD + L1 turns your mic on or off, hold TOUCHPAD + R1 to talk, TOUCHPAD + □ opens the Room menu. Hold OPTIONS + TOUCHPAD for your friend's PS button and hold L1 + R1 + OPTIONS + TOUCHPAD to leave, as before. TOUCHPAD alone still reaches the game, a tenth of a second late. The app opens on this list every time; press ✕ **Got it**. When the PS5 asks who you are, choose Quick Play. Not tested on a PS5 or PS4 yet.
- **Chat over the game in PS5Upload Play.** TOUCHPAD + △ shows the last messages, quick messages and a keyboard: ✕ types, R2 sends, ○ closes. The game gets no buttons while it's open. New messages show over the game for a few seconds. Not tested on a PS5 yet.
- **Host a room from the TV and chat.** In PS5Upload Play, **My room › Chat** reads the room's messages and sends quick messages and typed lines. Voice from the TV isn't there yet. Not tested on a PS5 yet.
- **Two ways to talk, on every device.** **Mic on/off** (the default) sends only your voice when you speak, never silence; **Push to talk** sends while you hold the key. The same keys work on any controller in the app and the join page (TOUCHPAD + L1, hold TOUCHPAD + R1, TOUCHPAD + △; on controllers without a touchpad, Back/View). Fixes a PS4 mic that sent silence while on. Not tested with real controllers or on a PS4 yet.
- **Chat and voice on a computer.** Press Enter to chat over the game (Enter sends, Esc closes); tap ` to turn the mic on or off, or hold it in Push to talk. The host's full screen now has the mic and chat too, and the host's mic stays on when the Room panel closes.
- **Chat and voice on phones.** One big mic button with a red dot while it sends, and a chat sheet above the on-screen controls; swipe down to close. A short tip shows how the first time you join a room on a device. Not tested on a phone yet.
- **Clearer voice messages.** A browser that can't run voice says so (chat still works), and the engine's web page over plain http points to the secure page.
- **Room setup says who can play.** "Players need a game with local multiplayer; others can watch."
- **The PS5 app's package now says PS5 in its name.** The release file is `PS5Upload-Play-PS5-FAKE99261-<version>.pkg`, like the PS4 one, so stores and people can tell the two apart.

## 13.1.11

- **Create a room step by step, with your PS5 checked live.** **Create room** now walks you through it: stop Remote Play first if it's running, set up the room, get your PS5 ready, choose who can join, then check and open. **Get your PS5 ready** says what a room needs (for 4 players: you plus 3 more users on the PS5, all signed in; viewers need nothing), ticks each line as soon as it's done, and gives the exact steps at the PS5 for anything left: add users once, sign them in again after a restart, switch back to yourself. You choose which PS5 user is you. **Who will join?** picks the picture format: any device including PS4 (H.264), or PS5s, computers and phones (HEVC). Opening is never blocked. Not tested on a PS5 yet.
- **You choose which PS5 user each player plays as.** When someone joins, their card says "Alex joined. Choose which PS5 user Alex plays as:"; until you choose, they can watch but not play. Each user plays for one player at a time, your own user is never offered, and someone who played with you before gets their last user suggested for you to confirm. Choosing a profile on the TV is turned off for now; we'll bring it back when there's a safer way to do it. **Guests play as** in Settings is gone. Hosting from the TV with PS5Upload Play works the same way: a waiting player's row in **My room** says **Choose a user**. Needs the updated PS5Upload Play on the players' PS5s and PS4s. Not tested on a PS5 yet.
- **PS4 players get a picture with one click.** PS5Upload Play PS4 can only show H.264. When a PS4 joins while your stream uses HEVC, its card on your screen now shows **Switch to H.264**: the stream restarts in H.264 and the room stays open. The PS4 is shown as a PS4 everywhere ("On a PS4"), and the room list on a PS4 marks rooms whose host must switch first. Needs the host's PS5Upload and the rooms service updated. Not tested on a PS4 yet.
- **Play on my PS5 / PS4.** The invite page's button for sending an invite to your console now names both, and PS5Upload Play's phone code says the same words.
- **PS5Upload Play: "Join a room".** The home screen's first choice is now **Join a room**. The PS4 app no longer offers **Host from this PS4**: PS5Upload streams from a PS5 only.
- **Friends' consoles.** The list of consoles that played with you now covers PS4s too.
- **The "Added to the queue" note goes away (#1017).** On the Minion page the green note stayed on screen after the install finished; it now goes after a few seconds.
- **Game cards show the file or folder name (#1140).** On the Minion page's library, a card now shows the name of the game's file or folder under its title when the two differ, so a game whose title is in another language is easy to find.
- **The PS5's log now shows each Tailscale connection (#1055).** With "Put this PS5 on Tailscale" on, the helper's log gets a line when a device connects to the PS5 (its Tailscale address, the port, whether it came directly or through a Tailscale relay, and whether it was let in or turned away and why) and a line when it ends (how long it lasted, bytes each way, and who closed it or why it was cut). Nothing you send is logged. This helps find where a relayed connection stops. At most 8 lines a second; the rest are counted in one line. Send the helper again after updating. Not tested on a PS5 yet.
- Test and build housekeeping.

## 13.1.10

- **Faster, steadier installs straight from a network share (#1017).** Since 13.1.0 an install from a share read the package one piece at a time, so it was slower and more uneven than copying. With **Faster copy from network shares** on (the default), it now keeps several reads going at once and reads further ahead, as copies do. The helper's log says how fast each install read and how long the PS5 waited. Send the helper again after updating. Not tested on a PS5 yet.
- **A game's details fit a phone on the Minion page (#1017).** The details and the buttons sat side by side and the title ID broke across two lines; on a phone the buttons now go under the details and words stay whole.
- **Games show as installed when an install finishes (#1017).** On the Minion page a game stayed "Not on this PS5" after its install ended until you left the page; Games and the library now update by themselves.
- **No Stop button once the PS5 is installing (#1017).** The PS5 can't stop an install it has started, so Stop showed "Stopping…" and then "Done". The Minion page now hides Stop at that point and says: uninstall the game afterwards if you don't want it. Needs the updated helper.

- **Pick up an unfinished upload, even from another folder (#1120).** At the bottom of the **Upload** screen, open **Unfinished uploads on this PS5** to see the folders this computer started sending that stopped part-way and are no longer in the queue (the PS5 keeps them for 7 days). **Resume from…** takes one up again from a folder with the same files, also when it has moved to another drive: every file is checked first, what matches stays on the PS5, and the rest is sent again. **Discard** deletes what was already sent. Only the computer that started an upload sees it. The PS5 is asked only when you open the list, so normal uploads are not slowed. Needs the updated helper. Not tested on a PS5 yet.
- **Join any room with its room code, from anywhere.** Type your friend's 6-character room code in the app's join box, under **Have a room code?** on the website's join page and Rooms page, or in PS5Upload Play under Join › **Enter a room code**, and you join their room even when you're not on the same network, whether it's Public or Private. The room code finds the room; if the room has a password you're asked for it, and the host still lets you in. PS5Upload Play now goes straight to the room code keyboard; a room code that isn't found falls back to the computers on your network, as before. The host's room panel shows the room code with **Copy code**. Needs the host's PS5Upload updated too. Not tested on a PS5 or PS4 yet, and not tested against the live rooms service yet.
- **PS5Upload Play PS4 joins rooms over the internet and has room voice.** It no longer needs to be on the same network as the host: it connects over the internet by itself, as the PS5 app does. In a room you can talk and hear the others, with the same volume, mute and game-sound dip settings. The DualShock 4's SHARE button belongs to the PS4, so there is no hold-to-talk: you talk while your mic is on in the Room menu. If it starts on a PS5, it says it is the PS4 version and closes; still, do not install it on a PS5: on some PS5s, opening a PS4 test package switches the console off before any app starts. Not tested on a PS4 yet.
- **Simpler room settings.** Creating a room and Room settings now show just who can see it (Public or Private), a password, the size, whether people you've played with get in without asking, and viewers. Everything else is under **Advanced**. Friends rooms are now Private rooms: people you've played with still see your room. If someone keeps typing wrong room codes, your room panel says so and offers **New code**.
- **Close room keeps the room closed.** Opening **Your room** again used to start a new room at once, so closing seemed to do nothing. Now it says the room is closed and offers **Open a new room**.
- **Rooms are now Public or Private.** Friends rooms are now Private. Asking to join without a code from the same Wi-Fi works only in Public rooms. People you've played with get in without asking however they join: link, code or the Rooms list. A room keeps one code for as long as it is open; **New link** gives it a new one. Not tested on a PS5 yet.
- **Safer rooms.** A guest can no longer pick the host's PS5 account on "Who's using this controller?": people from the Rooms list or with a code play only as a profile you chose in **Guests play as**, and wait until you choose one. One person can't take all of a room's seats: one device or home gets at most three. Not tested on a PS5 yet.

## 13.1.9

- **Stream & Install through a USB adapter no longer fetches parts of the package twice (#986).** A 64.6 GB install moved 73.6 GB over the adapter: the PS5 kept data it had fetched ahead only until something else needed the room, often before the installer read it, and fetched again pieces the installer had already read. Data fetched ahead now stays until the installer has read it, and the PS5 only fetches ahead as far as it has room for. In a test on one computer with the installer's reading pattern, up to 28% extra traffic went down to none, at the same speed. Bug reports now show how much was fetched twice. Send the helper again after updating. Not tested on a PS5 yet.
- **Duplicate cleanup asks which copy to keep (#1096).** "Keep the largest copy" could keep a big game image and move a smaller package of the same game to the Trash. Now **Choose the copy to keep** lists each copy with its kind, size and place, and you pick the one that stays; the others go to the Trash as before, and updates and DLC stay. PS5Upload keeps one copy by itself only when the copies are exactly the same. Same on the game's page in the app and on the Minion page.
- **A room's join page has a Cancel button.** Picked a room from the Rooms list by mistake? **Cancel** takes you back to the list.

## 13.1.8

- **The PS5 page no longer lists PS4 save exports as games, and big folders without games no longer stop the scan (#1096).** A PS4 save export keeps its own game info and cover, so each one showed up as a game named after a number. Folders that say they hold save data are now passed over. A folder with thousands of files and no games in it (emulator data, Minecraft add-ons) used up the scan's share for its drive and left the note "the scan stopped at its limit"; each top folder now gets its own share, and such a folder is skipped without that note. Needs the updated helper; press **Scan** again. Not tested on a PS5 yet.
- **Friends who join with a link can change their keyboard keys.** On the invite page, press the controller button on the top bar and open **Keyboard controls**. Not tested on every browser yet.
- **Install several packages from a drive in one go (#1121).** In **Files**, and in Files on the Minion page, select packages and choose **Install selected**: you see them with their total size, base games first, then updates, then DLC, and can change the order. Each installs as its own item in the queue, one after another; one that fails doesn't stop the rest, and you're told which failed and why. Other selected files are listed as skipped. Not tested on a PS5 yet.
- **Some packages you build no longer refuse to start with "corrupted data" (0x80a4000c).** About one game in sixteen got a package whose layout the PS5 rejects when the game starts, depending only on its size. The package now keeps the layout the PS5 expects, and PS5Upload checks it while building. Tested on a PS5 Pro, FW 13.60: a package that failed now starts. Thanks to trocololo.
- **Unreal games packaged from a played copy no longer carry its leftover settings and logs.** The `Saved` folders an Unreal game writes while it runs are left out of the package; It Takes Two hung at its title screen with them. Other games keep any folder with that name. Thanks to trocololo.

## 13.1.7

- **Copying a save to another PS5 works every time (#1101).** The copy could still fail with "writing there is not allowed" after 13.1.5: a part of the save that had just been deleted could still count as busy for a few seconds, depending on timing. A delete now frees its folder the moment it ends. Needs the updated helper on the PS5 you copy to. Tested copying from a PS5 Pro to a PS5, FW 13.60.
- **Copying a save onto a save that is already there works for games with an empty part (#1101).** Some games, Minecraft among them, keep a part of their save that holds no game files yet. Copying such a save to a PS5 or user that already had one stopped with "the shared save's … has no files". That part now goes across as it is, empty. A save where every part is empty is still refused. Tested copying from a PS5 Pro to a PS5, FW 13.60.
- **Save Data names saves that editions of a game share (#1119).** Some games keep their saves under another edition's title ID (for example an Asian edition saving under the European ID). Those saves showed only the ID; they now show the installed game's name and cover. Backup, restore and copy still use the save's own folder. Not tested on a PS5 yet.
- Library updates.
- **The PS5 page scans every drive of the PS5, and big add-on packs no longer take the other games' covers (#1096).** The scan of **This PS5** shared one limit across all drives, so a busy internal drive could use it up before the USB and M.2 drives were looked at, and one folder with thousands of files ended the whole scan. Each drive now has its own limit, and a huge folder is skipped past instead. On a share, a game with hundreds of add-on packs used up the room for covers, so games after it showed none; add-ons now get only part of that room. Needs the updated helper; press **Scan** again. Not tested on a PS5 yet.

## 13.1.6

- **Download to PS5 keeps going when the connection drops, and can continue later.** The PS5 now downloads a link in pieces, over up to 4 connections at once when the server allows it, which is faster on servers that limit each connection. When a connection breaks, the PS5 tries again by itself and carries on from where it stopped. If the download still stops (the network is gone for a while, the PS5 restarted), start it again with the same link and file name to continue it: pieces already on the PS5 are kept for 7 days. The PS5 checks the server still has the same file before using them. A server that can't send pieces works as before, starting again from the beginning if the connection breaks. Tested with self-tests (dropped connections, a file changed on the server, busy servers). Not tested on a PS5 yet.
- **Download to PS5 checks HTTPS certificates.** An https:// link no longer needs "download without checking": the PS5 checks the server's certificate against the same list of trusted authorities browsers use. For a server you trust that has its own certificate, tick **Don't check the certificate**. Needs the updated helper on the PS5. Not tested on a PS5 yet.
- **Download to PS5 works when the PS5's DNS can't find the server.** If the PS5's own DNS finds no address for the link (or answers with a blocked address), the PS5 asks a public DNS server (1.1.1.1, then 8.8.8.8) for that one name. Not tested on a PS5 yet.
- **OnionHEN in the payload list.** OnionHEN, a homebrew enabler with a Toolbox in the PS5's Settings, can be sent from **Payloads** like the others. Load kstuff first, and use one homebrew enabler at a time. Not tested on a PS5 yet.
- **Game patches download from the patch collection's new address.** The collection moved; the app now asks the new address directly instead of relying on a redirect.
- **Stream & Install blames the firewall only when it could be the firewall.** A failed Stream & Install used to suggest allowing PS5Upload through this computer's firewall whatever went wrong. Now that hint shows only when the PS5 lost or could not make its connection; other failures (another install running, a package the PS5 refused) just offer **Retry via upload**.
- **Six more PS5 install errors in plain words.** For example "the PS5 is not connected to a network", "the game must finish installing first" and "the PS5's installer took too long; try again", instead of only a code.
- **A warning before sending two homebrew enablers at once.** Sending OnionHEN while etaHEN runs (or the other way round) now asks first: they should not run together, and the second may not start or the PS5 may stop responding.
- **Faster installs through a USB network adapter (#986).** The PS5 now keeps 64 MB of the package ready instead of 32 MB while it installs through the relay, which measured faster on a 2.5G adapter.
- **Minion on a phone: long badges stay inside the game card (#1096).** "Update available (… → …)" ran over the next card on narrow screens; it now wraps. Not checked on a phone yet.
- **Getting np-fake-signin: a clear way through when its page blocks the app (#1112).** Its project page now lets only a web browser download the file, so the app's download fails. Instead of suggesting an internet problem, the app now says to download np-fake-signin-ps5.elf (1.4) in a browser and use **Use a file instead…**.
- **Minion: Install all DLC (#1096).** A game with two add-ons or more gets an **Install all DLC** button in its page, which queues every add-on package at once (one copy of each, the newest when there are several). Not tested on a PS5 yet.
- **Minion: backports no longer show as updates (#1096).** An update package kept as a backport (named or filed as one) no longer makes an installed game say "Update available". Turn on **Backports count as updates** in the Library to get the old behaviour; a backport's own row still installs it either way.
- **ps5-mvfg in the payload list.** Frame generation for PS5 games (30 to 60 fps, or 40 to 120 on a 120 Hz screen) can be sent from **Payloads**. It needs your own Lossless.dll from the Lossless Scaling app, and because it changes the running game like PS5Upload's Cheats, the app asks first when Cheats is on. Not tested on a PS5 yet.
- **Play Rooms chat works from a phone again.** Joining a room from the PS5Upload app on a phone opens the game full screen, and the short rules notice that comes before the first chat message opened hidden behind the game. So a quick message did nothing and a typed message never went out, for the host or anyone else. The notice now shows over the game. Tested with the room's chat and voice on a PS5 (FW 13.60): the notice, quick and typed messages, open mic and push-to-talk, and the host's mutes all work. Not tested on a phone with this version yet.

## 13.1.5

- **Installs: "Another install is running on this PS5" no longer sticks after the PS5 restarts.** While the PS5 prepares a big package the app waits for its answer, up to about 30 minutes for a 50 GB game. If the PS5 restarted during that wait, the app kept waiting anyway and refused every other install to that PS5 until the time ran out, even after the restart. The app now notices within a couple of minutes that the PS5 went away. Not tested on a PS5 yet.
- **Saves: copying a save to another PS5 works again (#1101).** The copy failed with "writing there is not allowed", and putting the old save back failed too. Right after the copy deleted one part of the old save, the PS5 still counted that finished delete as running, so it refused the next part. A finished delete no longer blocks anything. Needs the updated helper on the PS5 you copy to. Tested on a PS5 on firmware 13.60 with the same steps the copy takes.
- **Security housekeeping.** Build workflows get write access only in the job that needs it, and the PS5Upload Play build image is pinned to an exact version.

## 13.1.4

- **Bug report: a refused write on the PS5 says why (#1101).** When the PS5 refused a copy with "writing there is not allowed" (for example copying a save to another PS5), its log had no trace of it. The helper's log now names the folder, the rule that refused it, and the folder's real location, so a bug report shows the cause. Needs the updated helper.
- **PS5 page: big shares with many add-ons are scanned whole (#1096).** The scan of a share stopped after 500 packages, so on a share with large add-on packs (one game alone can have 246), games in later folders were missing. It now lists up to 5000, and when a scan still stops at its limit, the helper's log says so. A package too short to read is logged with its size. Needs the updated helper; press **Scan** again. Not tested on a real network share yet.

## 13.1.3

- **Games: the app and the PS5 page now read a game library the same way.** The app now also finds a game packed as a split `.7z` or `.zip` (`.7z.001`, `.7z.002`, ...), a package kept next to a backport folder's `sce_sys`, games up to 12 folders deep (it stopped at 6), and a title ID in a file name between `-` and `_`; it no longer counts games in a NAS recycle bin or snapshot folder as copies. The PS5 page no longer counts the same game at another version as a second copy, joins an archive to the game named in its folder, and counts a split archive's whole size. Not tested on a real network share yet.
- **PS5 page: an extracted game folder joins its packages (#1096).** A game folder (for example `app/CUSA16746`) whose game info names no title ID showed as a card of its own, titled with the folder's name, beside the same game's packages. The folder's name now gives the title ID when its game info doesn't, so it is one game with its packages. Needs the updated helper; press **Scan** again. Not tested on a real network share yet.
- **PS5 page: the library scan says why a game's packages are missing (#1096).** When a share listed a folder or a package that the PS5 then could not open (no permission for it, held by another program, a link the server does not resolve), the scan left it out without a word. The share log in a bug report now names each one and why. This does not yet fix the missing packages themselves. Needs the updated helper. Not tested on a real network share yet.
- **Bug report: "Post to GitHub" now fills every answer (#1053).** GitHub never fills a drop-down list from a link, so "Where in the app?", "How often?", "When did it start?", "The app runs on" and "PS5 model" stayed empty. On the bug report form these are now short text boxes that list the answers, and the app fills them. The issue title is made from what you were doing and the first line of your description. Screenshots you add in the app are in the zip; GitHub doesn't let the app attach files, so drag the zip (and any screenshots you want shown) into the issue.
- **Play: a paired user who is no longer on the PS5 says so (#1009).** Play › **Play as** and the paired users in **Set up** now mark a pairing whose user was removed from the PS5 (or is gone after a reset) as **not on this PS5**, show each user by the name the PS5 has for them now, and Play warns when Start is set to such a user, so you can pick another one or **Forget** it. Start always plays as the user picked under **Play as**; bug reports now also say which PS5 user each stream's pairing belongs to. Needs the updated helper. Not tested on a PS5 yet.
- **Minion: the log says why an install from a share was copied first (#1073).** Games installs a package on an SMB share straight from the share. When that can't start, it copies the package to the PS5 first, as before; the helper's log now names the reason, so a bug report shows it. Packages on FTP, FTPS, WebDAV or SFTP servers, game folders, and packages on a USB or extended drive are still copied first. Send the helper again after updating. Tested on a PS5 on firmware 13.60.
- **Minion: copying from a server that can't read from the middle works (#1073).** On the PS5's own page, a copy or install from an FTP server that doesn't support resuming a download (no REST) read the whole file and then failed at its very end with "not supported"; from a WebDAV server without partial downloads (no Range) it failed at once; and an install from either stopped with "not a package" instead of copying it first. Now the package is copied in one go and installed. Tested on a PS5 on firmware 13.60 against both kinds of server.
- **Minion: games install without copying first from every kind of server and from USB drives (#1073).** Games and Files on the PS5's own page now install a package straight from an FTP, FTPS, WebDAV or SFTP server, like from an SMB share, and a package on a USB drive or extended storage installs where it is instead of being copied to the PS5's internal storage first, so the PS5 needs room for the game once, not twice. The queue says **Installing from the share** or **Installing from the drive**. A server that can't read from the middle of a file (some FTP servers, some WebDAV servers) is noticed before the install starts and the package is copied first as before; if a server starts refusing during an install, the install ends with a clear error instead of waiting. The helper's log says why a package was copied first. Game folders are still copied. Send the helper again after updating. Tested on a PS5 on firmware 13.60.
- **PS5 page: full file names on a phone (#1096).** On a phone, a game's packages and the Files list showed their path and name cut off with "…", so two similar files looked the same. They now wrap onto more lines and show in full. A package the scan can't read is also logged with its first bytes, so a bug report shows what the file is. Needs the updated helper.
- **PS5 page: updates kept as patch packages show up in the library (#1096).** On the PS5's own page, a PS5 update or backport kept as a patch package (often named like `...-4xx.pkg` or `...-5xx.pkg`, in folders such as "backport (4.xx Only)") was skipped as "not a package", so only the game itself was listed. These packages are now listed as an **Update** of their game, with their version. Needs the updated helper; press **Scan** again after updating. Not tested on a real network share yet.
- **Games: a small archive next to a game is no longer a duplicate (#1093).** A small `.zip`, `.7z` or `.rar` kept beside a game (for example a 5 MB zip of add-ons next to a 200 GB package) made the game show **Duplicate**, and **Remove extra copies** offered to delete the archive. An archive much smaller than the game (under a quarter of its size) is no longer counted as a copy of it, in the app and in the **N copies** tag on the PS5 page. A packed copy of the whole game still is. Not tested on a real network share yet.
- **Play: sound no longer breaks up when it reaches the phone in bursts (#1095).** On some phones the stream's sound arrives a few pieces at a time. The sound buffer then ran dry between bursts again and again, and the sound that piled up was thrown away, so all sound came out broken and distorted (worse with a small **Sound buffer**). Now the buffer grows by itself when this happens, up to 200 ms, and shrinks back toward your setting once the sound flows evenly again. Not tested on Android hardware yet.
- **Play on Android: a PlayStation controller's touchpad works as the touchpad (#1095).** A DualSense's or DualShock 4's touchpad is a device of its own on Android, so moving a finger on it did nothing in a game, and on some phones touching or pressing it worked like a mouse instead (it could even grab the mouse on the picture). Now, during a stream, the app sends the fingers on it and its press to the PS5 as the controller's touchpad, over Bluetooth or USB. The fingers need Android 8 or later and no other mouse or touchpad connected; otherwise the touchpad press works as before. Not tested on Android hardware yet.
- **Stream & Install: big PS5 games no longer fail after 15 minutes (#1098).** Before a PS5 game starts downloading, the PS5 prepares the install, and for a big game that takes a long time (on one user's PS5, 13 minutes for a 65 GB game). The app gave up after 15 minutes, so a bigger game such as a 141 GB one was called failed while the PS5 was still preparing it. Now the app waits longer the bigger the package is (about 20 seconds per GB on top of the 15 minutes, up to 4 hours). Needs the updated installer, which the app sends by itself. With detailed logs on, the log also shows how fast the PS5 takes each part of the package it asks for, which tells a slow PS5 from a slow computer. Not tested on a PS5 yet.
- **Stream & Install through a USB adapter: the helper fetches each piece the PS5 asks for all at once (#986).** The PS5 asks for a game about 18 MB at a time. The helper used to fetch only a small window ahead of where the PS5 was reading, so the adapter's connections sat idle a third of the time while the PS5 waited. Now, as soon as the PS5 asks for a piece, the helper asks for all of it, spread over the adapter's connections, within the same memory as before. If anything goes wrong it goes back to the old way by itself, and `PS5UPLOAD_USB_RELAY_RANGE_AHEAD=0` turns it off. Needs the updated helper. Not tested with a USB adapter yet.
- **Website: anonymous page-view counts on our own server.** The website's home and FAQ pages now count visits on the Play Rooms server: each view sends only the page and the name of the site you came from, and the server adds 1 to a counter. No cookies, no third-party scripts, nothing kept about you, and nothing is sent when your browser has Do Not Track or Global Privacy Control on. The footer and the privacy notes say so. Nothing changes in the apps.

## 13.1.2

- **Games: an update or a package that couldn't be read no longer shows as a second copy of the game (#1093).** A PS5 update kept as a patch package was labelled **Game**, so the game showed **Duplicate** and its page listed two Game packages. It is now labelled **Update**. A package at another version than the game (for example a backport built as a whole package, 1.0.301 next to the game's 1.0.300) is no longer counted as a spare copy, so **Remove extra copies** never offers it. A package that couldn't be read because the connection to the server dropped shows **Not known yet**, doesn't count as a copy, and is read again on the next scan. Your library re-reads its packages once after updating. Not tested on a real network share yet.
- **Games registered from a folder start again after the PS5 restarts (#1084).** Registering a game folder attaches it to the PS5, and a restart of the PS5 takes that away: the tile stayed on the home screen, but the game would not start until you registered it again. Now the helper attaches every game folder you registered again when it starts, and again within a minute when a drive with games on it (USB or M.2) shows up later. While ShadowMount+ or another mount tool runs, it is left to attach them, as before. In Games, a game's **Something wrong?** check also gets a **Register again** button when its folder is not attached. Needs the updated helper. Not tested after a full PS5 restart yet.
- **Library updates.** Newer versions of the libraries the app uses for zstd, xz and 7z archives (including a security fix in zstd), FTP and FTPS sources, internet play, the build tools and the app's icons. Nothing should look different. Not tested on a PS5 yet.
- **Play: the picture-in-picture window keeps the picture's shape and remembers where it was (#1083).** In the desktop app, when you finish resizing the small picture-in-picture window, it now fits itself to the picture (usually 16:9), so there are no black bars. A new button next to the pin turns this off. The window also opens again at the size and place you left it, even after restarting the app; if that place is on a screen that isn't connected anymore, it opens where it used to. Not tested on Windows yet.
- **Tailscale: an extra public address for routers that never connect directly (#1055).** When your home router lets no direct Tailscale connection through, every device away from home showed "relayed" and Remote Play was too slow. If you run a UDP port forwarder or tunnel from a server you control to the PS5's Tailscale port, enter the server's address (for example `203.0.113.5:40000`) under **Extra public address (advanced)** in the PS5's Tailscale panel: the PS5 offers it to your devices as one more way to connect directly. Empty by default; a wrong address is simply not used. Needs the updated helper. Not tested with a real forwarded port yet.
- **Install from a link: an expired link no longer says the file changed.** A link that stops working part-way (a download link from a file host or cloud storage that expired, or a download-limit page in place of the file) was sometimes reported as "The file at this link changed during the install". Now it says the link stopped giving the file and to get a new link. A different date on another server for the same file no longer counts as a change either, and a server that sends the whole file instead of the part asked for is read correctly near the start, or said plainly further in. A file that really changed (another size, other bytes) is still caught. Not tested with a real expiring link yet.
- **Helper: its own settings and records are no longer writable by other apps.** The helper's settings, records and logs on the PS5 were created writable by any program on the console; they are now writable by the helper only (readable by others), and the PSN sign-in backup is readable by the helper only. Games, uploads and other files made for you keep their open permissions. A few other code-scan findings were tidied (a key copy cleared reliably, files checked once opened). Not tested on a PS5 yet.
- **Test and build housekeeping.** Two engine tests that could fail on a slow, busy machine now wait for what they check instead of a fixed time, and the fuzz targets' lockfile is kept at the app's version with every release. Nothing changes in the app.

## 13.1.1

- **Older PS5Upload now says it needs an update for internet play.** PS5Upload before 13.0.17 can no longer use the rooms server, and until now it only said "The rooms list refused the request" or that the invite service couldn't be reached. Now its Rooms list shows one card, **Update PS5Upload to use rooms**, with where to get the new version, and its internet invite shows **This PS5Upload is too old for internet invites and rooms: update to 13.0.17 or newer**. This is a change on the rooms server only, so it reaches versions already installed. Not tested with an older app against the live server yet.
- **USB adapter: uploads go through it again once the app says they will (#986).** Since 13.1.0, with the app saying transfers go through the PS5's USB adapter, uploads still went over the PS5's own network port. The app keeps one connection to each PS5, and 13.1.0's live sync of what happens on the PS5 kept that connection busy all the time, so the one made before the adapter came up was never replaced. Now a connection that only reads is moved to the adapter, and the log line of an upload over the PS5's own port says why the adapter wasn't used. Not tested with an adapter yet.
- **Stream & Install no longer says "Another install is running" when nothing is (#1080).** Since 13.1.0, an install the app queued could be refused at once with that message, with nothing installing on the PS5: the app's own turn for the PS5's installer was counted as someone else's install. The app and the install now count as one. Tested on a PS5 on firmware 13.60 from a Mac; not tested from Windows yet.
- **Rooms: see whether the rooms server is working.** The Rooms list (in the app, the web UI and the website's Rooms page), Play Together's invite and PS5Upload Play's Join screen now show a small line: **Rooms server: online · 42 ms**, **Rooms server unreachable**, or **Update PS5Upload to use internet rooms** when the server no longer accepts your version. Tap it for what it means (your internet or the server, when the app can tell) and **Try again**. Not tested on a PS5 yet.
- **Play: picture in picture can stop staying on top.** In the desktop app, the small picture-in-picture window now has a pin button next to its sound and Back buttons: tap it to let other windows go over the picture, tap again to keep it on top. On by default, as before, and the app remembers your choice. A browser's or Android's picture in picture always stays on top, so the button isn't there. Not tested on Windows yet.
- **Install: "another install is running" says who.** When an install is refused because something else is installing on the PS5, the message now names it, for example "The PS5's own page is using this PS5's installer (Installing Astro Bot)" or "PS5Upload on Office PC is installing on this PS5". Not tested on a PS5 yet.
- **Accounts: the sign-in section no longer shows another console's or user's state.** Switching console or user quickly could leave the PlayStation Network sign-in section showing the answer of the one picked before; only the newest answer is shown now.
- **For developers: the engine's API starts getting typed answers and error codes.** `GET /api/version`, `/api/engine/update` and `/api/cache/artwork` now answer from Rust types, and the app uses TypeScript types made from them (`client/src/api/generated/`). Console file errors from the helper (list a folder, drives, new folder, permissions, delete) also carry a `code` next to the same `error` text. Nothing you see in the app changes.
- **Build housekeeping.** The Rust toolchain is pinned (rust-toolchain.toml), a library the app uses was moved off a withdrawn release (pin-project-lite 0.2.19), the build checks that the AVA1 C in the helper is exactly the published AVA1 release, and code scanning now also reads the helper's own C. Nothing changes in the app.
- **Settings shared through the engine are kept more safely.** The engine's shared settings file (the console list and the settings every browser shares; in Docker it sits on the data volume) now records its format version. The first time 13.1.1 starts it keeps a copy of the old file next to it (`web-shared.json.v0.bak`), and every save now replaces the file in one step, so a crash or a full disk mid-save can't leave it half written. Nothing changes in the app, and going back to an older version still reads the file.
- **Game libraries: three plain settings, and a suggestion after a crash (#1064).** On a game's page, the switch for a backport's own libraries now says **used (default)**, **off for this game** or **on for this game**, and lets you pick one. "On for this game" uses them even when game libraries are turned off in ShadowMount+. When a game crashed last time with its libraries in place, its page says so and offers **Turn off for this game**; nothing changes until you tap it, and the note goes away once you choose or after a run that doesn't crash. Needs the updated helper. Not tested on a PS5 yet.

## 13.1.0

- **Play Together: a friend whose controller the PS5 won't take is told so (#1079).** On some PS5s (one on firmware 4.03 in the report) the console accepted a friend's controller but refused everything pressed on it, so pressing PS did nothing on the TV. The app then took a later ✕ as the friend picking a user and turned PS off for them. Now nothing counts as a pick until the PS5 has taken some of their input, PS keeps working for them, and when the PS5 keeps refusing their controller both your page and theirs say so instead of "Your controller is ready". The top bar on a friend's page no longer runs under the ping and chat buttons at the top right. Extra controllers on firmware 4.03 still don't work; not tested on a PS5 with that firmware.
- **Accounts › Remote Play: the account ID's two spellings are labelled plainly.** The base64 ID and the same ID as a decimal number now read **Base64** and **Number**, each with its copy button, and a wrong account ID's message asks for the hex, base64 or decimal form.
- **Play: the controller can keep playing while another app is in front (#1078).** For the stream on a second screen while you use the PC: turn on Play settings › Controls › **Controller keeps playing when PS5Upload is not in front**. Off by default. In the Windows app it works with a DualSense or DUALSHOCK 4, in the Linux app with any controller the app reads; not in the Mac app or a browser. The keyboard and mouse still need PS5Upload in front. Not tested on Windows or Linux yet.
- **Play: a DualShock 4's light bar follows the game, and a DualSense shows its player number (#1013).** In the desktop app, a DualShock 4 connected by USB or Bluetooth now gets the light-bar colour the PS5 sends, like a DualSense, and goes back to blue when the stream ends. A DualSense's small player lights under the touchpad now show which player the PS5 made it (one light for player 1, two for player 2, and so on) and go off when the stream ends. Not tested with a DualShock 4 or a DualSense yet.
- **Play on a phone: L3 and R3 on the on-screen controller.** Double-tap a stick and keep your finger on it to press it in (L3 on the left stick, R3 on the right); you can still move the stick while it's pressed. Each stick shows a small L3 or R3 label. On a keyboard, F is L3, G is R3 and H is the PS button; Play's Settings › Keyboard controls lists every key and lets you change them. Not tested on a phone yet.
- **Play: pairing and waking a PS5 at an IPv6 address work.** With a PS5 added by an IPv6 address (for example a Tailscale address starting with fd7a:), pairing failed with "resolving fd7a: No such host is known": the app cut the address at its first colon. The whole address is used now. A Tailscale IPv4 address (100.x.x.x) has always worked. Not tested with an IPv6 PS5 address yet.
- **USB adapter: a connection that keeps dropping is set aside for longer.** When transfers through the USB adapter kept starting and then stalling (seen with large packets on, where something between the computer and the adapter loses the large packets), the app went back to the adapter every 10 seconds, so uploads kept starting on it and stalling. Each drop in a row now sets the adapter aside twice as long (up to 5 minutes), and uploads use the console's own network meanwhile. If this happens to you, turn off **Large packets** first. Not tested with an adapter yet.
- **Play Together: pass your controller to a friend and watch (#1076).** In a Play Room, a viewer's or a player's ⋯ menu now has **Pass your controller (you watch)**: they play as you on your PS5 user, your picture and sound stay on, and your own controller stops playing. **Take back control** (above the players, or **Take your controller back** in their menu) gives it back to you at once; a viewer then goes back to watching. Not for people from the public Rooms list; PS and Create are blocked for them as for any friend, unless you turned that off. Not tested on a PS5 yet.
- **Play with a DualSense: the light bar no longer goes out (#1009).** When the PS5 sends no light-bar colour, which it does for the whole stream in some setups, the app wrote that as black and turned the light bar off. Now the controller keeps its own light until the PS5 names a colour. Not tested with a DualSense yet.
- **A game's own libraries can be turned off on its page (#1064).** When a game with a `fakelib` folder (usually a backport) starts, the PS5Upload helper puts those libraries in place of the system ones. A backport made for an older firmware can carry libraries that make the game crash on a newer one, for example when it loads a save, and the folder inside an installed package cannot be renamed. The game's page (On this PS5) now has **Game libraries: on (turn off)** for every game with a `fakelib` folder. Turned off, the helper leaves them alone from the game's next start, and its log says so. Nothing changes for other games. Send the helper again after updating. Not tested on a PS5 yet.
- **Stream & Install through the USB adapter is fast again (#986).** 13.0.22 made it slower (about 50 MB/s instead of 80). The PS5 reads a few small pieces near the end of the package before it reads the rest from the start, and the helper kept the data it had fetched ahead of those reads for the whole install, so it never fetched ahead again and waited for every piece. Data fetched ahead that nothing is reading toward any more no longer holds things up. Send the helper again after updating. Not tested on a PS5 yet.
- **Play on Windows: the keyboard and mouse always come back from a stream.** When the app gives them back (Ctrl+Alt, Esc held, another window in front) but the stream's page doesn't answer within about 1.5 seconds, the app now minimizes its window, which makes Windows give the mouse back without the page. A key that Windows still counts as held down (its release got lost) no longer stops Ctrl+Alt from working. The report this comes from was on 13.0.16; 13.0.19 and 13.0.22 already added the main ways out, so update if you're on an older version. Not tested on Windows yet.
- **Mac: Cmd+H with "Keep running in the menu bar" on hides the Dock icon too.** Hiding PS5Upload (Cmd+H, or Hide in the app menu) now goes to the menu bar the same way closing the window does, and Show in the menu bar icon brings it back. With the setting off, Cmd+H works as before. The red close button quitting the app instead of going to the menu bar was fixed in 13.0.16: if it still quits, update. Not tested on a Mac with the full app yet.
- **Tailscale on a phone away from home: the PS5 connects, and Remote Play starts (#1055).** Turning Wi-Fi off switched PS5Upload's own Tailscale off for 30 seconds, then a minute, then two minutes each time you tried again, while the phone already had mobile data. It now comes back in about 2 seconds. Over mobile data the connection to the PS5 goes through a relay that can take a second or more each way, and several waits were made for the home network: the PS5's status (2 s), Remote Play's first contact (2 s), the start of a Remote Play session (10 s) and the app's own connection (10 s). Through Tailscale they now wait long enough, and pairing asks the PS5 again if its first try is lost. "Try again (os error 11)" now reads "the PS5 did not answer … within N s".
- **Browsing a saved server on a phone shows the file names again (#1068).** The View, Install and Send to PS5 buttons sat beside each file and took the whole row, so the name was cut to nothing and the size ran under "View", upright or sideways. When there is no room beside the name, the buttons now go on a line under it.
- **Files: copy from a saved server through the drive button (#1068).** On a phone, the drive button in Files now lists your saved servers (Shared Folders) as "Copy here from …": pick a file on the server and it is copied into the folder open in Files. This is the same as ⋮ › Add files › the server, which stays.
- **Console play time shows a game's whole play time, not its last session (#1072).** The library's play time for a game came from the PS5's session log, and only the newest session was read, so a game played for two days could show 5 hours. It now uses the total the PS5 keeps for each game (added up for every user on the console), and for a game the PS5 keeps no total for, adds up all the sessions the log still has. Send the helper again after updating.
- **Tailscale: reach more ports on the PS5, if you want to.** The PS5's Tailscale panel has **Also reach these ports on the PS5 over Tailscale**: type ports like `2121, 8084` (ranges like `2122-2130` work), or turn on **All TCP ports**, which warns that every service on the PS5 then becomes reachable to your allowed devices. Use it for FTP, a payload manager or a payload's web page away from home. It is off by default; only the devices on the PS5's list get in, like for Remote Play, and PS5Upload's own console-only ports are never shared. **Make FTP passive mode work on port 2121** lets FTP apps list folders and copy files without changing their settings, and a long copy keeps its FTP connection open. The ports in your list carry UDP too. A port with nothing listening on the PS5 is refused at once, and a connection whose device went away is closed after about 2 minutes. The panel shows how many connections are open and how many were refused. Send the helper again after updating. Not tested on a PS5 yet.
- **Convert: games that stopped at the title screen or said their data was damaged.** Many games, Unreal Engine games especially, ask the PS5 whether each part of the game is installed before they load it. Converted packages declared only one part, so the PS5 answered "no such part" for the rest, and the game waited at its start screen for ever, showed missing or wrong text, or reported its data as damaged. Packages now declare as many parts as the game uses, taken from the game's own files, and every part shows as installed. Checked on a PS5 on 13.60 with a test app, which now finds every part installed, and with an Unreal Engine game, which still plays; the games from the reports were not tested. Convert the game again to get the fix.
- **Sign in (offline) no longer asks for a file.** **Sign in** in Play › Set up and Accounts now gets the newest PS5 build of np-fake-signin from its project page, shows its version and checksum before sending, and keeps the copy under Payloads › Your payload sources. **Use a file instead…** still sends a file you pick. The sign-in step lists what np-fake-signin needs, in order, and ticks what the PS5 already shows: a user signed in, an account ID with the same name, Sign in, then a full restart (not rest mode), the jailbreak and the helper again.
- **After the restart, Play › Set up checks the sign-in and says why it didn't take.** It shows each check (the helper back, the PS5 restarted, the right user, the account ID, the PS5 showing the account signed in) and the most likely reason first: the helper not sent again yet, not restarted yet, another user or nobody signed in, no account with the user's name, the account ID gone, or an old or unknown copy sent.
- **"Remote Play is switched off" says when the sign-in is the reason.** When the account isn't signed in, the message now says first that the PS5 keeps Enable Remote Play greyed out until it is, with a button to the sign-in step.
- **FAQ:** what to check when the sign-in doesn't stick after a restart, and why turning on the controller at the PS5 can end a friend's stream.
- **Minion: all your games in one grid, and installs straight from a network share (#1073).** **Games** on the PS5's own page now opens on one grid: the games installed on the PS5 and the ones on your network shares and drives, one card per game with its cover, version and **Installed**, **Update available** or **Not installed**. Filter by installed, not installed or updates, by PS4 or PS5 and by place, and search by name, title ID, content ID or path. A game's page can install the game and then its newer update in one go, and asks before every install, showing the name, version, size and how much free space it needs. A package on an SMB share is now installed straight from the share, so the PS5 needs room for the game once, not twice; if that can't start, or the package is on an FTP, WebDAV or SFTP server, it is copied to the PS5 first as before. On a PS5 test with a 56 MB package, installing from the share took 21 seconds against 24 seconds for copying it first. The share can go away for a short while during an install: the install waits and carries on when it is back. The library is scanned again by itself when it is a day old. Home shows **Your library**, or how to add a share when there is none, and **On Drives & Shares** is now called **Library**. Send the helper again after updating.
- **Minion: install a newer full copy of an installed game (#1073).** When a share or drive has a full game package with a higher version than the one installed, the game shows **Update available** too, and its page offers **Reinstall with version …**. It asks first and says plainly that the installed game is removed before the new one installs, that saves are kept, and that if the install fails the game is gone until it is installed again. A copy with the same or a lower version is not installed over it, and says which version is installed. Send the helper again after updating.
- **The PS5's page and the apps take turns installing (#1073).** An install started on the PS5's page now waits while the app on your computer is installing, and says which device it waits for, instead of failing. The apps wait for the PS5's page the same way ("This PS5"). Minion's Home shows an install the app started, and which computer each upload comes from. When you install or uninstall a game on the PS5's page, the app's list of installed games updates by itself.
- **The app, the PS5's own page and every other device now see what each other is doing, and stop each other from clashing.** The PS5 keeps one list of who is using what: installs, uploads, copies to and from network shares, deletes, moves. Deleting or moving a folder that is still being copied to the PS5, or a package that is being installed, is refused with who is doing it ("X is still being copied to the PS5 from Desktop. Stop that copy first, or try again when it finishes."), from the app and from the PS5's page alike, and also for older apps. Only one install runs at a time on the PS5, whoever starts it: an install from the PS5's page waits while the app installs, and the other way round, and the same game twice is refused. The PS5's page shows "In use by" and waits for "This PS5" or the device by name. Clean-up skips what is in use and says so. The PS5's page updates as things happen instead of asking every second, a library scan made by one device is seen by the others, and the PS5 now starts its installer itself so two apps can't replace it at once. Send the helper again after updating. Older helpers keep working as before.
- **Minion: SFTP servers.** Files › **Network servers** can now add an SFTP server too: pick **SFTP** or paste an address such as `sftp://nas/games`, then sign in with a password or a private key (ed25519 or RSA without a passphrase, pasted or picked from a file; the PS5 keeps it encrypted and never shows it again). The first time, the PS5 shows the server's key fingerprint to trust, and it refuses a server whose key changed until you trust the new one. Browse, copy (a cut-off copy picks up where it stopped), the queue and Games › Library work as with a share. On the PC, **Servers on the PS5** can add SFTP servers and copy ones saved on this computer. Needs the new helper: send it again after updating. Tested on a PS5 (13.60): a 2 GB and a 4 GB copy matched the source, also with the server stopped and started again mid-copy.
- **Minion: FTP, FTPS and WebDAV servers, next to SMB shares.** Files › **Network servers** (before: Network shares) now adds an FTP, FTPS, WebDAV or WebDAV over HTTPS server as well as an SMB share: pick the kind, or paste an address such as `ftps://nas/games` or `https://nas:5006/remote.php/dav/files/me` and the kind follows it. Browse, copy, the queue and Games › Library work with them as with a share. The first time the PS5 connects to an FTPS or HTTPS server it shows the server's certificate fingerprint to trust; if the certificate changes later, it says so and shows the old and new one. FTP and plain WebDAV warn that the password is sent unencrypted. On the PC, **Servers on the PS5** can add them too, and copies FTP, FTPS and WebDAV servers saved on this computer, with their trusted certificate. Needs the new helper: send it again after updating. Not tested on a PS5 yet.
- **Minion can clean up and tidy your game library.** On a game page with more than one full copy, **Keep the largest copy, free …** removes the others with the same rule as the app. The confirmation lists every file with its size and place, and you hold ✕ for a second to remove. Copies on the PS5's drives go to a PS5Upload trash on the same drive, where you can put them back for 7 days. A network share has no trash, so a copy there is deleted for good, and the dialog says so. **Organize…** files a folder's games into PS5 or PS4 folders with clear names, the same layout as the app's Collection. It shows every move first, checks each file again just before it moves it, and has **Undo last organize**. A game page can also **Check this copy**, **Mount** or **Unmount** an image, and **Make a compressed image** of a game folder. The Library now lists `.zip`, `.7z` and `.rar` files and unpacks them, from a network share too. Nothing is removed or moved while another device is still copying into it. Tested on a PS5 on its internal drive; on network shares not tested on a PS5 yet.
- **Stream & Install through the USB adapter: a rare helper crash is fixed.** When the app connected to the helper, the connection could start before the helper had finished setting it up, which could crash the helper or mix up connections. Found by a test; never seen on a PS5. Send the helper again after updating.
- **RAR archives on the PS5: security fixes from the archive library update.** The extractor's RAR reader (libarchive) is updated to 3.8.11: a damaged or hostile RAR can no longer ask for an oversized link, and reading across the volumes of a multi-part archive is more careful. Send the helper again after updating.
## 13.0.22

- **Big uploads no longer wait minutes for "Checking on the PS5" at the end (#986).** With **Check files on the PS5 after writing** on (the default), the PS5 reads each big file back from its drive while it arrives. When the data came in faster than the drive could also read it back, the check fell behind and the rest was read after the last byte: a 64 GB file over a fast USB adapter arrived in 3 minutes and then took 2 more minutes to check. The PS5 now asks the app to wait whenever the check falls more than 1 GB behind, so writing and checking finish together. On a PS5's internal drive a 16 GB copy with the check went from 203 to 122 seconds. Every byte is still read back from the drive and compared, as before. A drive can only read and write so fast at once, so with the check on, the speed is set by the drive (on the tester's M.2 about 250 MB/s); turning the check off gives the full network speed but no longer reads the files back. Send the helper again after updating.
- **USB adapter: faster uploads by default on 5G and 10G adapters (#986).** A tester's RTL8159 went from about 260 to 350 MB/s with 128 KiB USB transfers, so **Automatic** now uses 128 KiB on the RTL8157 and RTL8159. If the PS5 refuses the larger transfers, the adapter goes back to 48 KiB by itself, as before. If you picked a size yourself, it stays; **48 KiB (previous default)** is there if you want the old size. Send the helper again after updating. Not tested on an RTL8157 yet.
- **USB adapter: Maximum speed (experimental, #986).** A new switch under **Settings › This PS5 › USB Ethernet adapter** gives the adapter more memory on the PS5 to receive with (4 MB instead of 1.5 MB) and keeps twice as many USB transfers ready. At 128 KiB the tester's adapter often had no transfer ready and dropped some packets, which slows the upload; this is meant to fix that. It's off by default, and if the PS5 can't give the memory or the transfers, the adapter uses the usual settings and says why. Not tested on a PS5 yet.
- **USB adapter: 16K packets are safer (#986).** Most switches, 10G ones included, don't pass 16K packets, so the setting now says it needs a direct cable to your computer (or a switch that passes them) and stays off by default. If 16K packets never arrive, or go missing on the way, the adapter goes back to 9000 by itself for that session and says why in the settings. Not tested on a PS5 yet.
- **Stream & Install through the USB adapter is much faster (#986).** It ran at about 80 MB/s because the PS5 reads the end of a package early, and after that the helper stopped reading ahead, so every piece was fetched only when the installer asked for it. The helper now reads ahead after every piece the installer asks for, asks for the next piece before the last one has arrived, and the app uses six connections instead of four. In a test on one computer the same reading pattern went from about 80 to 300-450 MB/s. Bug reports now also say how the installer read the package and how long it waited. Send the helper again after updating. Not tested on a PS5 yet.
- **Installs from a link the PS5 can't download itself, such as PS5Upload Play's update package.** When the PS5 was handed a download link it couldn't fetch (a release download ended at once with error 0x80431073), the install failed instead of going through this computer. Now this computer reads the link and serves the package to the PS5, and a request for Stream mode always goes that way. If updating PS5Upload Play still fails, this computer downloads the package first and then installs the downloaded file. A link this computer can't read now says "Couldn't read the package from the link" instead of failing on the PS5. Not tested on a PS5 yet.
- **Website and FAQ brought up to date.** Play Rooms now come right after the top of the home page, with a "Rooms open now" line and a button to the open rooms. The downloads list PS5Upload Play's .pkg, and the Docker page mentions its secure https page for playing from a phone. The FAQ answers why an upload is slow, how to press L3, R3 and PS and type on a phone, and says that Play needs iOS 16 or later: on iOS 15 it has no sound and controllers may not work (#1066).
- **Rooms are easier to find.** Home and Play now show how many rooms are open ("Rooms open now: 3 public · 1 private"), and a click opens the Rooms list. The line is hidden when no rooms are open or the rooms service can't be reached, and it checks at most once a minute. Rooms is now in the sidebar, right under Play. When you open a Public room, your room says "Your room is listed in Rooms" with a **Copy link** button for the website's Rooms page, so friends can find it there. On the PS5, PS5Upload Play shows "N public rooms open now" under **Join a friend's game**. Not tested on a PS5 yet.
- **Play: Keyboard & mouse says where the mouse works.** The PS5's own menus (the home screen, Settings) don't use a mouse, so in Keyboard & mouse or Mixed mode moving or clicking the mouse there does nothing, even though the app shows "PS5 sees: mouse ✓" (the PS5 has the mouse; turning the mode off shows "Mouse disconnected" on the TV). Settings › Controls now says so: the mouse works in games that support a mouse, and the keyboard's arrow keys, Enter and Esc move through the menus. The FAQ has the same answer. The log now says, when a Keyboard & mouse session ends, how many mouse and keyboard reports the PS5 took, so a mouse that does nothing in a game can be told apart from one that never reached the PS5.
- **Play: the way out of a stream's keyboard and mouse capture works again after the page reloads.** When the app had to give the mouse back because the picture stopped responding, and the page was then reloaded, the next capture in that page was not watched by the app, so Ctrl+Alt read from the system (Windows) and the other safety nets did nothing for it. It is watched again now. The FAQ now also says what to do if a stream ever keeps your keyboard and mouse. Not tested on Windows yet.
- **Stream & Install no longer hangs when the PS5 gets stuck part way (#1060).** When the PS5 stopped taking new data in the middle of a package but kept asking again for a small part it already had, the install stayed at the same percentage for ever and held up everything queued after it. After 15 minutes with no new data the install now ends, says at what percentage the PS5 stopped, and, when an earlier try of the same package stopped at the same place, says the package file is the likely cause, not the connection, and suggests checking it with **Check the copy** in Collection or copying it again. The package is kept, and the app goes on serving it in case the PS5 picks up again. Not tested on a PS5 yet.
## 13.0.21

- **Payloads: the kstuff builds are described neutrally.** The kstuff builds in the Payloads list are now named the same way ("kstuff-lite (drakmor)" and so on), and each one says what it is, which firmware its own release notes list, and to send only one.
- **PS5Upload Play installed from its package is recognised.** After installing PS5Upload Play from its .pkg, the Play Together card and Settings › This PS5 said it wasn't installed and offered to install it as a folder on top. They now see it, show its version and say it was installed from its package. Update installs the newer PS5Upload Play package through the install queue (the PS5 must reach this computer, like any Stream & Install), Remove uninstalls the package, and no folder copy is ever put over a package install; the PS5's own PS5Upload page says the same and offers no folder install over it. Send the helper again after updating for the PS5's page. Not tested on a PS5 yet.
- **Installs of PS5 packages with a non-PPSA title ID now finish as installed.** A PS5 package whose title ID doesn't start with PPSA (for example PS5Upload Play's own package) was checked as if it were a PS4 package, which must keep its exact size; the PS5 rewrites packages when it installs them, so a finished install ended as "unverified". PS5Upload now goes by the package's own header to tell PS5 from PS4 packages. Not tested on a PS5 yet.
- **Screenshots & Clips: downloads show their progress (#1062).** Downloading a clip to this computer showed only a spinning button, and the activity bar at the bottom said "Nothing running", so a 16 GB clip gave no idea how far it was. Each clip being downloaded now shows a bar under its row with how much of how much, the percentage, the speed and the time left, and a Stop button; it also shows in the activity bar and Activity like other transfers, and clicking it there opens Screenshots & Clips. Downloading several shows which one it is on ("Downloading 2 of 5"), and a clip preview shows the same figures while it downloads (closing the preview now stops that download).
- **Upload & Install says which drive installs go to (#1065).** The install queue now says that installs go to your PS5's Installation location (Settings › Storage). Click it for how to change it on the PS5: Settings › Storage › Installation location, with separate choices for PS5 games and apps and for PS4 games and apps. PS5Upload can't pick the drive for each install, because the PS5's installer takes no drive; it always uses that setting. Game folders still go to the drive you pick under Destination.
- **kstuff that was loaded earlier is recognised.** A kstuff loaded earlier can stay in the PS5's kernel with no running program, so the app said kstuff wasn't running although fake packages worked. The game page's **Something wrong?** check and the Payloads page now read kstuff's own lines in the console's log and say **kstuff is active (loaded earlier)**, and when the PS5 refuses to start a game the app no longer blames a missing kstuff if the log shows one. With no program and nothing in the log, the check now says it can't tell instead of saying kstuff is missing.
- **Bug reports say how a game ended and whether the helper changed its libraries (#1064).** When a game starts, the helper's log now says whether the game has its own library folder (`fakelib`) and whether the helper put it in place. When the game ends, the log says how long it ran and how it ended (for example "signal 11 (SIGSEGV, a crash)"). This helps find out why a game crashes only while the helper runs. Nothing about how games run has changed. Send the helper again after updating. Not tested on a PS5 yet.
- **Play: DualSense light bar follows the game (#1013).** The PS5 sends the controller's light colour during Remote Play, but the app never set it, so the light bar stayed as it was. In the desktop app it now shows the game's colour on a DualSense, by USB or Bluetooth, also when the controller is connected after Start, and goes back to the usual blue when the stream ends. Not tested on a PS5 yet.
- **Play: a DualSense connected after Start now vibrates (#1009).** When the DualSense was plugged in, switched on or woke up only after a stream had started, the app wrote the game's rumble only to the browser side, which can't vibrate a DualSense on Windows, so nothing was felt until the stream was stopped and started again. The rumble now goes straight to the controller as soon as the app finds it, for the rest of that stream. Trigger effects and haptics still need a new start (the PS5 decides those when the stream begins), and the app still tells you so. Not tested on Windows yet.
- **Linux: fewer freezes in Play at 1080p, and no wrong "decoding on the processor" note (#996).** On some graphics cards the Linux app has to convert every 1080p frame on the processor to draw it. When frames arrived in a burst it drew each one, even those that would never be shown, so the picture fell behind and skipped ahead. It now draws only the newest frame each time the screen refreshes. The note telling you the video is decoded on the processor no longer shows when the graphics card is decoding it. Bug reports now record how long drawing each frame takes. Not tested on a Linux PC yet.
- **Linux: Faster video, an experimental setting for smoother 1080p in Play (#996).** On most Linux computers the app turns off WebKit's graphics-card renderer to avoid a white window, so every frame is copied through the processor, and at 1080p a WebKit bug makes that copy fall back to a slow path. **Settings › Window › Graphics › Faster video (experimental)** keeps the graphics card's renderer on instead. It is off by default and applies after a restart. If the app crashes twice in a row with it on, it turns itself off and tells you once. The startup log and bug reports say whether it was on. Not tested on a Linux PC yet.
## 13.0.20

- **Payloads: the kstuff tip no longer favours one build.** The tip next to .ffpkg / .exfat images now says that mounting speed depends on the kstuff build, and its link opens the Payloads library on the kstuff builds, each with its own notes, so you can pick the one that fits your firmware and setup.
- **Payloads: kstuff-ng added to the catalogue.** kstuff-ng is a kstuff build for firmware 1.00 to 13.60 (beta), with fake-package install support on 12.00 to 13.60. It sits with the other kstuff builds on one card in Payloads; send only one of them. The fake-package note when installing now names it too. Not tested on a PS5 yet.
- **Play: says when the PS5 forgot the pairing (#1009).** After a PS5 reset, or after removing paired devices on the PS5, Play failed with "HTTP 403 / 80108b26" and no hint why. It now says the PS5 doesn't recognise this pairing any more and offers **Pair again**, which opens Play › Set up for that console at the pair step. Your saved pairing is not deleted; the new one replaces it. Not tested on a PS5 yet.
- **Tailscale away from home: clearer checks, and your device stays allowed on the PS5 (#1055).** Through PS5Upload's own Tailscale, the Connection check showed both ports answering whenever Tailscale listed the PS5 as online, even when nothing on the PS5 answered. It now really asks the helper and Remote Play through Tailscale and shows what answered. The PS5 only lets in devices on its own Tailscale list, and the app added itself to that list only when the PS5's Tailscale settings were opened at home; now it adds itself whenever it connects to the PS5 at home, so it still gets in once you leave. Away from home the app also gives a slow relay more time to answer, stops repeating an old "not answering" right after it switches to Tailscale, and the log says which way (home, USB adapter or Tailscale) each connection to the PS5 went. If it still doesn't connect away from home, connect once at home with this version, then try again. Not tested on a PS5 yet.
- **Linux: one crash no longer turns the graphics card's video decoding off for good (#996).** When Play crashed once while starting the picture, the app switched to decoding on the processor and kept it that way, so Play stuttered at 1080p60 even on a computer whose graphics card had decoded fine before. Now, if the graphics card has already shown pictures on your computer, that crash costs only the next start of the app; only a second crash in a row keeps it off. If hardware decoding is off in the app, the note over the picture now says so and opens Settings, instead of telling you to install drivers you already have. If your stream stutters since an earlier crash, turn **Settings › Window › Graphics › Hardware video decoding** back on and restart the app. Bug reports now name your graphics card's driver and say when the app itself turned the card off. Not tested on a Linux PC yet.
- **Linux: the window reloads instead of staying white (#996).** When the part of the app that draws the window (WebKitWebProcess) crashed or ran out of memory, the window went white until you restarted the app. It now reloads by itself and the log says why it stopped. Not tested on a Linux PC yet.
- **Rename a PS5 from its tab and from Manage PS5s (#1061).** Each console tab's menu now has **Rename** next to Move left, Move right and Remove, and each PS5 in **Manage PS5s** has a **Rename** button. The name turns into a field with the current name: Enter saves, Esc cancels. Leave it empty to go back to the default name (PS5 and its address); names can be up to 64 characters. The new name shows everywhere at once and is kept like the rest of the console list, so it stays after a restart and reaches the web UI and your other devices. Manage PS5s on a phone now opens over the whole screen.
- **Bug reports say more when a Stream install stops partway (#1060).** When the PS5 stops asking for a package in the middle of a Stream & Install, the log now records, after a minute, the last parts of the package the PS5 asked for and how each ended (sent in full, cut off by the PS5, or a read error on this computer), and the free space on each drive the PS5 installs to. A read error on this computer and a PS5 asking for an install this computer no longer serves are also logged as they happen. Nothing about how installs run has changed.
- **Play: play on the PS5 while you Go live or host a Play Room (#1041).** Play now shows which PS5 user a stream plays as ("Streams as"), with **Stream as another user…**, a short guide in Play › Set up that pairs a second user: switch to it on the PS5 (the guide sees the switch), then Pair, and your other pairings stay. When the PS5's user at the start is the stream's own and the picture is off for a room or Go live, Play warns before you pick that user on the couch. When the PS5 ends a stream because its own user was picked on the PS5, Play now says so instead of a general "taken over" message. Not tested on a PS5 yet.
- **USB Ethernet adapter: a faster way to receive, and speed settings to try (#986).** Uploads through a 2.5G, 5G or 10G adapter held at about 230 MB/s. The PS5 now receives on two threads: one keeps the adapter's USB transfers going while the other hands the data on, so the adapter is never left waiting while the PS5 works through what came in. Large packets now take one buffer each instead of six. New experimental settings under **Large packets** (Settings › This PS5 › USB Ethernet adapter): **USB transfer size** (64, 96 or 128 KiB instead of the adapter's 48), **Large packet size** 16K on 5G and 10G adapters (your computer and switch must allow 16K; a computer at 9014 still works), and **Previous receive method**, which goes back to exactly how it worked before if the adapter becomes unstable. When large packets are on but your computer sends small packets, the card says so and how to fix it on the computer (the FAQ has the steps). A bug report now records the receive settings, the packet size your computer used and how many lanes the upload used. Not tested on a PS5 yet.
- **USB Ethernet adapter: Stream & Install goes through it too (#986).** The PS5's own installer downloads a streamed package over the console's built-in port only, so Stream & Install couldn't use the faster adapter. Now, while the adapter carries your transfers, PS5Upload on the PS5 hands the package to the installer itself and fetches it from your computer through the adapter, reading ahead so the installer doesn't wait. If the adapter drops during an install, the rest comes over the built-in port and the install carries on; it goes back to the adapter when it's back. If the PS5 refuses the install that way, it is started again the usual way at once. The install still goes to the drive set in the PS5's own Installation location setting. Turn it off with **Use the USB adapter for Stream & Install** in Settings › This PS5 › USB Ethernet adapter. The log records which way each install went, the speed on each path, and any switch between them. Needs the new helper (send it again after updating). Not tested on a PS5 yet.
- **Rooms: Public and Private tabs.** The Rooms list on the website, in the app and in PS5Upload Play now has two tabs. **Public** is the list you know, with every filter and sort; private rooms no longer sit under it, so **Show private rooms** is gone. **Private** shows that people are playing: how many private games are running and how many players, then a plain card for each (the game or "Private room", players and seats, how long it has been open). There is nothing to press on them: a private room needs the host's code, and Enter a code is right there in the app. The app remembers which tab you last used. When filters hide every room, the list now says so, and "Filters on (N)" shows how many are set.
- **Rooms: "Near me" is now "Close to you (about 70 ms or less)".** It keeps rooms in your region or a neighbouring one, as before, and now says that this is estimated from your region, not measured.
- **Website Rooms page loads lighter.** The page now carries English only and fetches your language as a small file beside it, about 120 KiB less to download.
## 13.0.19

- **Play: the keyboard and mouse can always be taken back from a stream.** On Windows, a stream could keep the mouse while none of your keys reached it, so Ctrl+Alt and holding Esc did nothing and only turning the PS5 off gave the mouse back. Now Ctrl+Alt (pressed and let go) or holding Esc for about 1.5 seconds always gives them back, even when the picture isn't getting your keys; on Windows the app reads these keys from the system itself. They are also given back when another window comes to the front, when the window loses focus, when the stream ends or fails, and when the app closes or crashes, and every key and button held on the PS5 is let go. The log now records when the mouse was taken and given back, and why. Not tested on Windows yet.
- **PS5Upload Play as a .pkg.** Each release now also has PS5Upload Play as a PS5 package (`PS5Upload-Play-FAKE99261-<version>.pkg`), for consoles set up to install fake packages. Installing from ProsperoStore or from PS5Upload stays the main way. Not tested on a PS5 yet.
- **PS5Upload Play: a real rooms page on Join.** Join now lists rooms as cards like the website's Rooms page: the game, the host, players and seats, viewers, language and region, whether it needs a password, Join or Watch, and how well it should work from here. △ opens the same filters as the website (plus Works with my connection and Show private rooms), L1/R1 change the order, and the list updates by itself every 30 seconds while keeping your place. Enter a code and Type an address sit in a small bar at the top. When there are no public rooms, Join says so and that private rooms need the host's code. Not tested on a PS5 yet.
- **Rooms: private rooms show as locked cards.** The Rooms list in the app and on the website now also shows Private rooms, and Friends rooms to people who aren't the host's friends, as greyed-out cards with a lock, the game, the player count and how long the room has been open. They show no name, no host and no way in: only the host's code or invite gets someone in. Turn **Show private rooms** off to hide them. Room settings now say this under each choice. A room appears this way only when its host has this version and internet invites are on.
## 13.0.18

- **Tailscale: the app switches to Tailscale as soon as the PS5 stops answering at home (#1055).** After turning Wi-Fi off, Play, the helper and the Connection check could keep trying the PS5's home address for a while and say "The PS5 does not answer on the network", although Tailscale was on. Now, when the home address doesn't answer, the app checks again at once and goes through Tailscale if the PS5 is there. Through the Tailscale app, the PS5 also gets more time to answer over a relay before it counts as offline. Pairing Remote Play now works over Tailscale too (it used to try only the home address, and a pairing that got no answer showed "os error 11"); send the helper again after updating. The Connection check now says when Tailscale wasn't tried because this device doesn't know the PS5's Tailscale address yet, and the log records each address tried for a PS5 and what it answered. Not tested on a PS5 yet.
- **Files: scrolling to the end of a big folder stays at the end.** In a folder with thousands of items, dragging the scroll bar to the bottom could leave the list about three quarters of the way down, because rows that had not been shown yet were counted at the wrong height. Every row now counts at its real height.

## 13.0.17

- **Bug report: Post to GitHub fills the right boxes (#1053).** "How often?" and "When did it start?" went into the steps box, and the platform names on iPhone and in the browser didn't match the issue form's choices. Each answer now goes to its own field, the PS5 model is picked from what you typed (CFI number, Phat, Slim or Pro), and the link carries only the newest few warnings, so the page opens lighter on a phone. The zip still has everything.
- **Installs that the PS5 refuses for lack of space say so (#1050).** When the PS5 answers "not enough storage space" (0x80B22410), the app now says so and points to Settings › Storage › Installation location, naming any drive that is short. Before a stream install, a game that asks the PS5 for more space than a drive has free gets a note (it doesn't stop the install). If the PS5 reads only the start of the package and then nothing for 20 seconds, the install now says the PS5 may be refusing it (check its screen) or waiting for another install, instead of looking like it is still going. The log now records each install drive's free space, the size estimate, the size the game asks for, and your answer to the space question. Not tested on a PS5 yet.
- **Bug report: Create report always answers (#1036).** Create report stayed grey until "What went wrong?" had at least 8 letters, but nothing said which field it was waiting for, so on a phone it looked broken. The field is now marked Required, and pressing Create report (or the line beside it) takes you to the field that is missing and says what it needs. When a report can't be made or saved, Activity & Logs now says why.
- **Activity & Logs links to the bug report zip.** The logs there save one file each; a **Make a bug report zip** button at the top now takes you to Bug report, which puts them all, with your setup and the PS5 helper's log, in one zip.
- **Volumes explains why its numbers differ from the PS5's Storage screen (#1014).** The PS5 counts in GB and this app in GiB, so the same space reads about 7% bigger on the PS5; the PS5 also counts the space it keeps for itself as used. The note on internal storage now says both. Bug reports now include each drive's raw numbers (drives.txt), so a difference can be checked.
- **Bug reports closed for missing logs say so plainly.** The automatic note on GitHub now starts by saying the issue was closed only because it has no bug report zip, logs or screenshots, that nobody has judged the bug, and that it reopens by itself as soon as you add any of them. It also says where Bug report is on a phone and what to attach when you can't make the zip. An attached log file now also counts for the app version, and a comment that is edited to add a screenshot reopens the issue too.
- **USB Ethernet adapter: uploads no longer fall back to the PS5's own port because of a settings copy (#986).** PS5Upload keeps a copy of your settings on the PS5. When your settings were large, that copy was bigger than one message to the PS5 may be, so the PS5 closed the connection each time it was written (every few minutes). PS5Upload then took the USB adapter out of use for a while, and an upload started in that time went over the PS5's own gigabit port from start to finish; one running at that moment could be cut. The copy now always fits (the largest values, like histories, are left out of the PS5's copy, as before), and a message that is too large is refused before it is sent. The log also says why the adapter was or wasn't used and which link each upload took. Not tested on a PS5 yet.
- **Remote Play: the log records the PS5's users during a stream (#1041).** A bug report now shows which user was in front when a stream started, any user signing in or switching while it ran, and who was in front when it ended, next to the reason the stream ended. No names are recorded.

- **Rumble reaches a DualSense in the desktop app (#1009).** In Play with a DualSense, games' plain rumble was counted as played but the controller never shook, while the menu's haptics did. With the controller's trigger effects on, the app holds the DualSense itself, and the window's own vibration could not reach it. The app now sends the rumble to the DualSense directly, over USB or Bluetooth, and stops it when the stream ends or pauses, or when you switch to another window. Other controllers vibrate as before. A bug report now says where the rumble went and whether it reached the controller. Not tested with a DualSense yet.
- **Linux: a note when the picture is decoded on the processor (#996).** When your computer decodes Play's picture on the processor instead of the graphics card, 1080p60 can stutter. Play now says so once, with a link to the FAQ's steps for installing your graphics card's video decoding, or the advice to choose 720p. Bug reports now name the graphics card, whether its video decoding works, which decoder ran, and how long decoding took per frame.
- **PS5Upload and PS5Upload Play now name themselves to the Play Together hub.** The hub can then tell our apps and the website from other programs, which will later be kept off it. Nothing changes for you now; keep the app updated so internet invites and Play Rooms keep working once the hub starts checking.
- **Tailscale: your own relay servers work on the PS5 even when given only by name (#1044).** If your tailnet uses its own relay (DERP) servers and lists them only by host name, the PS5 couldn't reach them, because it has no way to look names up. PS5Upload now looks the name up for it and hands the PS5 the address; the PS5 still checks the relay's certificate against the name. The PS5's log now also lists the relay regions it got, which one it picked as home and why, and why a relay was skipped. Send the helper again after updating. Not tested on a PS5 yet.
- **Copying big files to an exFAT USB drive on the PS5 should keep its speed (#1049).** On some consoles, copying a large file (tens of GB) from the PS5's own storage to an exFAT USB drive started at about 300 MB/s and sank to about 23 MB/s. The PS5 can slow down a file written through the same handle that reserved its space, so each file of 1 GiB or more on an exFAT drive is now saved, closed and opened again before the copy writes to it (about 2 seconds per file). Thanks to Maxym77, who found this and sent the first patch. We could not make the slowdown happen on our own PS5 (a 96 GB copy stayed at about 265 MB/s with or without the change), so tell us if it still slows down for you. The helper log now also says, for each copy, which kind of drive each big file went to, how its space was reserved, and the speed once a minute, so a slow copy shows up in a bug report. Send the helper again after updating.
- **Adding a console no longer starts backing up all of its saves (#1047).** With Automatic backups on, adding any PS5 to the console list (a friend's one, say) started copying every save on it into your backup folder within a second. Automatic backups now have a list of consoles to back up. The consoles already backed up stay on, so nothing changes for them. A console you add later stays off, and Save Data asks "New console … isn't in automatic backups. Add it?". Before its first backup starts, it says how many saves the console has and how big they are, with Start backup or Not now. A console you turn off stays off. The engine log now says why each backup round started, which consoles it covers and how much it plans to copy.
## 13.0.16

- **The install queue shows free space on every drive a game can install to (#1042).** Upload & Install showed "free on internal storage" next to your installs even when the PS5 installs games to its M.2 drive, so a Stream & Install that went to the M.2 drive showed the wrong drive's space. The PS5 installs to the drive set in its Settings › Storage › Installation location, which PS5Upload can't read, so the queue now names each drive with its free space (for example "Internal storage (80 GB free), M.2 drive (900 GB free)") and says which drives the installs won't fit on. This is the same check each install already makes before it starts.
- **Closing the window keeps PS5Upload running in the menu bar or tray again.** Since 13.0.0, with "Keep running in the menu bar when the window is closed" (or "Close to the system tray") on, the red close button quit the whole app and the icon went away. Closing now hides the window, and on a Mac its Dock icon too, as the setting says; Show from the icon brings it back, and Quit there (or Cmd+Q) quits. Cmd+H still hides the app the usual Mac way, with the Dock icon kept.

## 13.0.15

- **Each file picker remembers its own folder (#1040).** Picking a payload and then a game on Upload & Install opened the game picker in the payload folder, and the other way round. Payloads, Upload & Install, Files, the Workshop (games and output folder), Save Data, Games folders, Settings and the other places that pick files now each open in the folder they last used. A picker you haven't used yet opens where it did before.
- **Play Rooms in Docker: guests are no longer offered "It's me".** On Docker Desktop every guest seemed to come from the engine's own computer, so each was offered the host's own seat (the host still had to agree). It's now only offered when the request really comes from the host's device.

- **USB Ethernet adapter: an adapter the PS5 can't use is named, not missed.** A USB network adapter with a Realtek chip PS5Upload doesn't drive (a gigabit RTL8153, the first RTL8156, or a 2.5G adapter that uses its maker's own USB ID instead of Realtek's) read "No adapter plugged in". Settings › This PS5 › USB Ethernet adapter now says it isn't supported and names the chip or the USB ID under Details. RTL8156BL and RTL8156BG adapters with Realtek's own ID (`0bda:8156`) are driven like the RTL8156B, as before. The FAQ now lists the supported chips. Send the helper again after updating. Not tested on a PS5 yet.
- **PS5Upload Play pairs with PS5Upload running in Docker.** Docker Desktop on a Mac or Windows makes every device look like the engine's own computer, so the engine could not tell which PS5 the app was on: pairing through the helper failed, and the TV said PS5Upload no longer knew the pairing. In a container the engine now goes by what the app holds, not by its address: the helper's one-time pass says which PS5 it is, and the pairing it makes works from then on. Pairing codes can't be used there (the engine couldn't tell which PS5 typed one), so the TV says so and asks you to connect to the PS5 in PS5Upload, which starts the helper, and then open the screen again. A pass that didn't work is now said as that, not as a forgotten pairing. Not tested on a PS5 yet.
- **PS5Upload Play: Back keeps your place.** Coming back from **Enter a code** to Join or watch put the cursor on the first room, where ✕ asks a stranger to let you join; it now goes back to **Enter a code**. Coming back from hosting to the main menu put it on **Join a friend's game**; it now goes back to **Host from this PS5**.
- **Back up now says what it is still waiting for (#1039).** With a copy of each backup kept on a PS5 drive, Back up now finished the backup in your folder first and then sent the copy to the PS5 and checked it there, which can take a few minutes on a USB drive. The row already said "Backed up 2 minutes ago" while the button kept spinning, with no word of why. The row now says what the button waits for: backing up from the PS5, copying the backup to the PS5's drive (named), or checking the copy there. The button clears when that is done.
- **Making a package into a read-only folder says which folder and what to do.** In the Docker web UI, building a package into a folder that is mounted read-only (or that the engine may not write) stopped at "Plan package" with only "Read-only file system (os error 30)". The message now names the exact file it could not write and says what to change: mount that folder read-write, or choose an Output folder the engine can write (in Docker, one under `/data`), not next to the source.
- **Feature requests: what gets built.** The feature request form and CONTRIBUTING.md now say plainly that PS5Upload focuses on bug fixes and improvements that help many users, and that requests fitting only one setup, game or rare workflow may be declined.

- **Bug reports include the PS5's transfer job log again.** The helper's log of each transfer job (opened, resumed, finished, failed) sat in a folder the PS5 never lets anyone read, because it also holds the console's pairing keys, so bug reports came without it. The log now sits next to the helper's other logs and rolls over at 1 MiB like them; the copy in the old place is removed. The pairing keys stay unreadable. Send the helper again after updating. Not tested on a PS5 yet.
- **Download to PS5 no longer leaves hidden half-finished files behind when the helper stops.** If the helper stopped during a download (a crash, a restart, the PS5 turned off), the hidden `.part` file it was writing stayed in the folder for good. The helper now notes each download's `.part` file while it runs, and removes the ones a stopped helper left the next time it starts or starts a download, once they have not changed for 10 minutes. Only those exact files are removed. Send the helper again after updating. Not tested on a PS5 yet.
- **PS5Upload Play joins rooms over the internet by itself.** Public rooms, your friends' rooms, internet invites and Play again now work from the PS5 alone: you no longer need PS5Upload open on a computer at home, only the person hosting does. Rooms say "Works from here". If a strict network won't let the connection through, PS5Upload Play tries PS5Upload at home when there is one, and otherwise says that it or Tailscale would get through. Nothing goes through a server. On a PS5 Pro, a public room opened in about 2 seconds, to watch and to play, and asking for a seat while watching worked. Both PS5s were on the same home network, so a join across two different homes is not tested yet.
- **Copies and installs from a network share are faster, and the faster way is now on by default (#1017).** Minion read a file from the share one piece at a time, so the line sat idle between pieces. It now keeps several reads on their way at once (up to 8 MB) and writes them to the PS5 in order. On a computer copying from a real Samba share over a link held to gigabit speed, a 2 GB file went from about 60 MB/s (the old way) and 90 MB/s (13.0.9's read-ahead) to 103–110 MB/s, close to what gigabit carries; folders of small files are about as fast as before or a little faster. Every copy matched the original byte for byte, also when the share's connection was cut mid-file. Minion Settings › **Faster copy from network shares** is now on for everyone; if a copy from your share stalls or fails, turn it off to read one piece at a time as before. Send the helper again after updating. Not tested on a PS5 yet.

## 13.0.14

- **Bug reports say why the PS5 ended a transfer connection (#986).** When an upload through a USB Ethernet adapter stopped part way and finished over the PS5's own port, nothing recorded why the PS5 had closed the connection. The helper now notes why each of its transfer connections ends (the computer stopped answering, the connection was reset, a sender that stopped reading, a broken or unexpected message, a refused device, a limit reached, a new connection replacing it, or a normal finish) and keeps the last 50 in a small file that the bug report includes. When a connection drops during an upload and PS5Upload reconnects, its log now says how the PS5 ended the old one, and so does the error if the upload then gives up. Send the helper again after updating. Not tested on a PS5 yet.

## 13.0.13

- **USB Ethernet adapter: back to 8 receive buffers, which was more reliable (#986).** 13.0.12 kept 32 buffers ready for incoming data. On a 10G adapter the buffers then never ran out, but uploads were no faster, and more of them stopped part way through the adapter and finished over the PS5's own port. The driver keeps 8 again, as in 13.0.11. The new figures in the bug report stay. Send the helper again after updating. Not tested on a PS5 with an adapter.
- **Saves backed up to USB can be restored after a factory reset.** A reset gives you a new user and account on the PS5, and **Restore from USB** only looked for backups of the current user, so it found none and said nothing. Save Data now has **Restore from a USB backup…**: it lists every backup on the drive, for every game and user, and marks those made by an account this PS5 no longer has as **From another account**. Pick one, pick the user to restore it to, and the save becomes that user's, even if they have no save of the game yet. If that user already has a save of the game, you are asked before it is replaced, and it is backed up first. The backup on the USB drive is never changed. **Restore from USB** on a game that has no backup of its own now opens this list for that game. The user must have saved any PS5 game once. Not yet tried on a PS5.

## 13.0.12

- **The Docker web UI also opens as a secure https page, so controllers, the microphone and Play's video work from a phone or another computer.** Over plain `http://<IP>:19113/`, browsers on other devices turn those off, so a controller did nothing. The engine now also answers on `https://<same address>:19114/` with a certificate it makes for itself. Your browser warns about that certificate once: check that its fingerprint matches the one in Settings › Secure connection, then continue. Settings › Secure connection on the plain page links to the secure one. Plain http keeps working for the PS5 and the desktop app. A standalone engine turns it on with `PS5UPLOAD_HTTPS=1`; `PS5UPLOAD_HTTPS_PORT` picks another port.
- **Releases always include the Android app.** 13.0.11's Android build failed on a passing problem in the build tools, so it first came out without the Android download and in-app update; the files were added afterwards. The release build now tries again instead.
- **Download to PS5: the PS5 can download a link by itself.** In Files, **Download from a link** now asks who downloads it. Choose **The PS5 itself**, paste an `http://` or `https://` link, and the file goes straight into the open folder; this computer does not need to stay on. You see the progress and can cancel; an unfinished download leaves nothing behind, and a file with the same name is only replaced if you tick **Replace**. The PS5 cannot check HTTPS certificates, so an `https://` link is marked **Not verified** and starts only after you agree: it is encrypted, but the PS5 cannot tell whether it reached the real server. For a checked download, choose **This computer** as before. Also available to agents as `files_download_url`. Send the helper again after updating. Based on the first version by @toovoo (#1028).
- **The Play Rooms notice is easier to read.** Its text has room on both sides, like the other dialogs, and a long dialog title wraps onto a second line instead of being cut off.
- **Play's setup guide links a video on setting up Remote Play on a jailbroken PS5.** Play › Set up has a **Watch the setup video** button for Modded Warfare's step-by-step video, and the FAQ links it too. Setting up the console itself (the jailbreak, the kernel patcher and the sign-in payload) isn't part of PS5Upload, and Play needs the PS5's own Remote Play working first.
- **PS5Upload Play: coming back from Filter keeps your place in Join or watch.** Closing the Filter sheet put the cursor on the first room in the list, ready to join or watch a room you never picked. It now goes back to the room it was on, with the same choice. If the filter hid that room, it lands on the first room you would join rather than watch.
- **PS5Upload Play's host screen shows L1/R1 for switching tabs.** Both buttons switch tabs; the hint at the bottom only said L1.
- **A Play Room made Public now opens Public, and shows in Rooms.** "Create a Play Room" sent your choices (Public, the name, the size and the rest) when the room opened, but the engine ignored them: every new room opened with the last room's settings, Private by default, so it never reached the Rooms list or the website's Rooms page. The room now opens with what you picked, and a choice the engine refuses (a reserved name, say) is shown before anything opens. With a real PS5, a room made Public was on the list in under a second and left it within seconds when it turned Friends or Private, and a guest joined from the list as a player and as a viewer; the open itself is covered by tests, not yet tried on a PS5.
- **Play Together and Go live work in the Docker web UI opened by a Tailscale name.** With the engine in Docker Desktop on a Mac or Windows, every device looks like the engine's own computer, and opening the web UI as `my-mac.tailnet.ts.net` was refused with "A reverse proxy on the engine's computer is in the way". Tailscale names, `.local` names and one-word names now work: no web page can point those names at your computer. Any other name still has to be listed, and the message now names the page's own name and the exact setting to add (`PS5UPLOAD_ALLOW_HOST=<that name>`).
- **The Play page says why a controller does nothing over `http://`.** Browsers hide controllers, and their best video decoder, from pages opened over plain `http://` from another device. The Play page and the stream panel now say so and give three fixes: open it as `https` (for example with `tailscale serve`), use `localhost` on the engine's computer, or add the address under `chrome://flags/#unsafely-treat-insecure-origin-as-secure` in Chrome or Edge. The FAQ has the same.
- **Docker Desktop: invite links and installs no longer use the hidden 192.168.65.x address.** Inside Docker Desktop (Mac or Windows) the engine only sees its virtual machine's address, even with host networking, and handed it to the PS5 and to friends' invite links. The engine now knows that address can't be reached: invite links use the name the page was opened by, and Health Check and the start-up log say to set `PS5UPLOAD_PKG_HOST_IP` to the computer's LAN address.
- **Agents can join a listed Play Room as a test guest.** `room_test_guest` (and `POST /api/join/test-guest`) now take a Rooms link (`…/join/#lobby=…`), knock as a guest from the list would, wait for the host to answer, and then join as a player or a viewer.
- **A backported game that has its own library folder no longer gets those libraries from PS5Upload when ShadowMount+ has them turned off (#1018).** When a game with a `fakelib` folder started, the PS5Upload helper always put that folder in place of the game's system libraries, even when ShadowMount+'s settings turn game libraries off. A backported Resident Evil Requiem on firmware 13.60 then could not load its own save (CE-107098-5) until the helper was stopped. Now, when ShadowMount+ runs and has game libraries turned off, the helper leaves them off too, and its log says so. With ShadowMount+'s default settings, or without ShadowMount+, nothing changes. Send the helper again after updating. Not yet tried on a PS5.
- **USB Ethernet adapter: more room for incoming data (#986).** The adapter driver kept 8 receive buffers ready for the adapter. The report from a 10G upload stuck at about 190 MB/s showed the console was not busy, but 19 times a second the adapter had no buffer left to put new data in, and frames it cannot store are lost, which slows the computer's sending down. It now keeps all 32 buffers it already sets up ready (about 1.4 ms of data at 10G instead of a third of a millisecond). If the PS5 refuses that many, it stays at what the PS5 takes. Whether it lifts the speed needs a test with an adapter; the bug report now also shows how full the buffers stayed and how many frames were dropped. Send the helper again after updating.
- **The app no longer replaces a patched elfldr that is already running (#1027).** If your boot list already loads PS5Upload's patched elfldr (for example from Payload Manager), the app used to replace it with its own copy after every boot, which restarts the loader and shows its notice again. Before replacing a loader, the app now checks whether it already drops a connection that has gone quiet, which is what the patched build fixes; if it does, it is kept. The check takes about 15 seconds, once per boot. The log now says what was decided and why. A stock elfldr is still replaced as before. Not yet tried on a PS5.
- **The helper's start-up log says when it could not open its error log (#1027).** This helps tell why a helper started from Payload Manager at boot stopped early. Send the helper again after updating.

## 13.0.11

- **A fake package can have a different name in each language (#1024).** "Name on the PS5" on Upload & Install has a new **Per language** view: one field per language the package has, labelled with the language (for example "Japanese (ja-JP)") and filled with its current name. Change any of them and press **Save names**: only the names you changed are written into the package, and every other language keeps its own. The names in all languages share the space the package has for them, so a counter shows how many bytes are left, and Save stays off, with the reason, while they don't fit (make one shorter to make room for another). Languages the package doesn't have can't be added. The one-name field works as before. Not yet tried on a PS5.
- **The PS5's Downloads list shows the game's name and cover.** A package installed from this computer showed up there as "PPSA01234 (Base)" with a grey box. It now shows the game's own name ("Title (Update 01.08)" for an update) and its cover; from a saved server, the name only. A package already on the PS5 still shows its ID and kind, without a cover. If the PS5 does not take the name, the install goes ahead with the ID as before. Checked on a PS5 on firmware 13.60. Thanks @asylumexp01.
- **Agents can test PS5Upload end to end on a real PS5 without anyone at the screen.** New tools for the built-in MCP server:
  - `rp_sequence` runs a list of button presses, waits and pictures over Remote Play in one call, and stops when the stream ends.
  - `rp_wait` waits until the PS5's picture changes or settles, instead of guessing how long a menu or a load takes.
  - `room_test_guest` joins a Play Room as a test guest, as a player or a viewer, over your Wi-Fi or the internet link, and says what it got: pictures, frame rate, round trip, answers to a seat ask. With it one agent can host a room and test joining, watching and asking for a seat alone. `room_test_guest_status` and `room_test_guest_stop` follow and end it.
  - `install_watch` says why an install ended as it did: the PS5's error code and what it means, free space on each drive, and a picture of the TV when Remote Play is on.
  - `scripts/app-ui.mjs` opens the app's own screens in a headless browser, clicks and types, and returns screenshots and the text on screen.
  - `docs/AUTOMATION.md` explains how to test each part this way, and what still needs a person.
- **Agents can work the PS5 without Remote Play.** For AI agents and scripts through the engine's API and MCP: press buttons on a virtual controller (`console_pad`), see which app has the screen and who is signed in (`console_ui_state`), and read the PS5's registry settings, snapshot them and see what a change on the console changed (`registry_read`, `registry_snapshot`, `registry_diff`). Registry reads never change anything, and passwords, tokens and account details come back only as a hash. The controller, the screen's app and the registry diff were checked on a PS5 on firmware 13.60; on a PS5 where nobody has used a controller yet they use the only signed-in user instead of failing with "no user". Without `bind: true` the PS5 asks "Who's using this controller?" at the first press. A screenshot without Remote Play is not possible: the PS5 refuses its own screenshot call from the helper. Send the helper again after updating.
- **PS5Upload Play shows the ™ sign in game names.** A room's game showed as "EA SPORTS? UFC® 6"; the app's font now has the trade mark sign.
- **PS5Upload Play's host screen stops asking you to make a Friends room Friends.** With nobody in yet, a Friends or Public room said "make the room Friends or Public so people can find it". That tip now shows only for a Private room; the others say no friends are in yet.

## 13.0.10

- **0x80B21104 can mean the install drive is full.** The PS5 installs games to the drive set in its Settings › Storage › Installation location, not to the one with the most room. A large game failed with 0x80B21104 because that drive (an M.2) was short of space, while internal storage had plenty, and the app said the package itself was not accepted. Now, before an install, the app warns when a drive the PS5 can install to has less free space than the game needs (about 1.2 times the package), names that drive and points to the setting. After 0x80B21104 it checks again and, if a drive is short, says so first. The app cannot read which drive the setting picks, so it names every drive that is short. It is a warning: you can still install.
- **"Skip files already there (fast)" skips them again.** Files sent to the PS5 kept the time they were uploaded instead of their own, so the fast check (same size and same time) never matched and every file was sent again. Files now keep their own modified time on the PS5, and a second upload of the same folder skips them. A copy on the PS5 keeps the original's time too. Checked on a PS5 on firmware 13.60. Send the helper again after updating.
- **Sending another payload no longer stops the PS5Upload helper.** A payload that only mentioned "ps5upload" somewhere inside (for example a file path) was taken for the helper: the running helper was stopped for it and the PS5 had none for a couple of minutes. Only the real helper replaces the running one now.
- **The game check and game covers say when the PS5 can't be reached.** With the helper down, "Something wrong?" said everything was fine and covers counted as "no cover". Both now say the PS5 or its helper did not answer, and a cover is tried again later.
- **Moving into a folder that does not exist yet works.** It failed with "fs_move_device_unknown"; the folder is now made first, the same as a copy does. Never for a drive that is not plugged in.
- **Less noise in the log while Play is set up.** On a PS5 without Hush, the check for it logged an error twice every 5 seconds. It is now a normal answer, and the check runs every 10 seconds instead of 5.
- **Power records on firmware 13.60:** a run time or boot count of 0 shows as not available instead of 0.
- **Drive sensors count the internal storage's free space the same way as the rest of the app**, without the space the PS5 keeps for itself (about 150 GB). Send the helper again after updating.
- **The port check runs as soon as a newly sent helper answers**, instead of saying "a helper is being sent" for about 20 seconds more.
- **Mac: a transfer that waits for macOS folder access now says so (#1022).** The first time PS5Upload reads from your Desktop, Documents or Downloads folder, a network share or a USB drive, macOS asks whether to allow it, and the transfer waits for your answer. That dialog can sit behind other windows, so the upload looked stuck. Now, if the first read is still waiting after a few seconds, the transfer stops with a message that names the folder and tells you to find the macOS dialog and click Allow. If macOS has said no, the message says where to turn access back on: System Settings › Privacy & Security › Files and Folders, under PS5Upload. Not tried on every macOS version yet.
- **Mac: getting ready to keep folder access after updates (#1022).** macOS treats each new PS5Upload version as a different app, so it asks about your folders again after every update. Release builds can now be signed with the project's own certificate, the same one each time, so macOS can see an update is the same app. This starts once that certificate is set up for releases; the first update after that may ask one last time.
- **Sign in (np-fake-signin): an old copy or the PS4 build is stopped before it is sent (#990).** A copy of np-fake-signin from its old download location (1.1 and earlier) crashed on the PS5 every time, so nothing was signed in. The app now recognises those files, and the PS4 build of any release, and says which file to get instead: the latest PS5 build from the project page linked on the Accounts page. The crash message also points at the file first.
- **FAQ: friends on Discord don't hear the game when you share the PS5Upload window.** On Windows the app's sound comes from a helper process, so a window share can send only the picture. The new entry lists what works: share the whole screen, let friends watch in a Play Room, or Go live.
- **USB Ethernet adapter: bug reports show where an upload's time goes (#986).** Uploads through a 5G or 10G adapter stay near 220 MB/s, with large packets on or off, to the M.2 drive or the internal storage, with 2 or 3 data lanes. That rules out the per-packet work, the drive and the network, but the old report could not show which step on the PS5 holds it back. The adapter's driver now times each step of an upload: waiting for the adapter's USB transfers, the pauses between them, the network stack, and handing the data to the helper. A bug report now includes those times for the last upload, and the driver's own log. Speed itself does not change yet. Tested on a computer only, not on a PS5: please send a bug report after a large upload through the adapter.
- **PS5Upload Play (the PS5 app): watching gets easier.** Not yet tried on a PS5.
  - **Ask for a seat while you watch.** The Room menu has **Ask for a seat** at the top. Your friend sees the ask and can give you a seat. It is greyed out with "No seat free" when every seat is taken, and with "Ask again in N s" after your friend says not now or you asked a moment ago.
  - **Watch with a code.** On the enter-code screen, △ turns **Watch only** on or off. With it on, the code lets you watch instead of play. If your friend's PS5Upload is too old for watching, the app leaves straight away and says so, so you never take a seat by mistake.
  - **"Can watch" filter** in Rooms: only rooms with a free place to watch. A room full of players still shows when you can watch it.
  - **Room cards say how your PS5 gets there:** "Works from here" for a game on your network, "Through <name>" when a PS5Upload on your home network plays it for you, or "Needs PS5Upload at home". The bottom of the list shows the same for all internet rooms.
  - Messages that said a computer is needed at home now say a computer **or phone** with PS5Upload open.
- **PS5Upload Play (the PS5 app): host a room from the couch.** Not yet tried on a PS5.
  - **Host a room** in My room (and straight away from Home's Host when no room is open): pick who can join (anyone with the code, friends or public), how many friends play, how many people can watch and a password, then press Start. If Remote Play isn't running, Start reads "Start Remote Play on <your computer or phone> and open the room": PS5Upload starts Remote Play for this PS5 and opens the room in one go, and the TV shows each step, including when the PS5 asks for the user's passcode (you type it in PS5Upload). If it can't, it says why, for example Remote Play not set up for this PS5 yet, or another PS5 streaming.
  - **Playing on the PS5 yourself:** a controller used at the PS5 ends a Remote Play stream signed in as the same user. When Remote Play would sign in as the user playing on the couch, the screen says so and lets you pick another PS5 user you paired in PS5Upload.
  - The first time you let people watch, the app says once that a viewer sees everything on your PS5's screen.
  - Only the console's owner (or the stream's user) can start a room from the TV, as with the other room settings that let more people in. Needs this PS5Upload version on your computer or phone.
- **Play Rooms: a viewer asking for a seat now shows a PS5 notification**, the same way an ask to join does, so you see it while you play.
- **Phone: "Watch on my PS5".** When you open a Play Room that takes viewers on your phone, the page that sends it to your PS5 now has **Watch on my PS5** next to Play. PS5Upload Play then joins to watch. Older PS5Upload Play versions still join as a player.
- **PS5Upload Play: a Play Room sent from your phone no longer shows "couldn't take that invite"** when a PS5Upload on your home network plays it. The PS5 joined anyway, but the phone said it failed.
- **USB Ethernet adapter: no more pause after each batch of received data (#986).** The adapter's driver paused briefly after it had taken each batch of data from the adapter, before it waited for the next one. Measured on a PS5, that short pause really lasts about 160 µs, three times what was meant, and it came after every batch. The driver now waits for the next batch straight away and pauses only when the console keeps waking it with nothing to take. This may raise upload speed through a 5G or 10G adapter; it has not been tried with an adapter yet, so please send a bug report after a large upload.

## 13.0.9

- **Minion Games: a backport package kept in a backport folder is listed (#1001).** A backport folder often holds the files laid over the game (`sce_sys`, `fakelib`) and the backported package next to them. The scan listed that folder and stopped there, so the package beside it never showed. It is now listed too, as an update with its Backport tag. Send the helper again after updating, then press Scan.
- **Minion Games: Scan reads only the place you picked (#1001).** With one share (or this PS5) chosen in "On drives and shares", Scan reads only that one instead of every share. With All chosen it reads everything, as before.
- **Minion Settings: "Faster copy from network shares (experimental)" (#1017).** A copy from a share read a piece, wrote it to the PS5, then read the next one, so the network waited while the PS5 wrote. Turned on, the next piece is already read while the last one is written, which can make copies and installs from a share faster. It is new and off by default; turn it off again if a copy stalls or the console misbehaves. Tested on a computer only, not yet on a PS5.
- **Bug reports include the network share log (#1001, #1017).** The log of Minion's shares (each package a scan could not read and why, and how long each share copy took and how fast) was kept where a bug report could not read it. It is now kept beside the helper's other logs and included in the report, and each finished copy notes its time, speed and read size.
- **FAQ: playing on the PS5 itself while Remote Play or Go live runs.** Using a controller connected to the PS5 ends the Remote Play stream (the PS5's own rule), and a broadcast with it. The new entry "Can I play on the PS5 itself while Play (Remote Play) runs?" explains a way players use: start Play as a second PS5 user, then pick your main user on the console's controller.
- **Play Rooms: a friend on a phone can press PS and ✕ again while the "One more step on the TV" card shows.** The card sat right over the on-screen controller's PS button, so only the menu button below it could be pressed and the TV's "Who's using this controller?" could not be answered. With the on-screen controller the card now sits in the middle of the picture, clear of the buttons, and it has a **Press PS** button of its own. The keyboard hint on the page now says H is PS.
- **Play: one way to press the PS button that always works.** The stream's bar has a **PS** button (click for a short press, the control center; keep it down for a long one, the home screen); its tooltip names the key (H by default). A phone's **⋯** menu in full screen has the same PS: tap it, or hold it for the home screen (the menu closes when you let go), and the on-screen controller's PS says "Keep holding for the home screen" while you hold it. A friend's page has a PS button on its bar too, for players only (never for someone watching, and not once the host has blocked PS for friends).
  - A very quick tap of PS (a touch, a click, a key) is now kept down long enough for the PS5 to see it, so it is never lost.
  - On Windows with an Xbox controller (or a pad a game launcher takes over), the app says once that the controller's own home button may go to Windows instead of the PS5, and what to use instead.
  - New, off by default: **Create + Options together send PS** under Play › Settings › Controls › Controller buttons, for a controller whose home button never reaches the PS5 (on an Xbox controller: View + Menu). Your button and key mappings stay as they are.
  - The FAQ has a new entry, "How do I press the PS button?", for every device and controller, the Game Bar and Steam settings that take the button, and what a friend presses on "Who's using this controller?".
  - Not tried with real controllers or on a PS5 yet: the PS5's side (short and long press, the user question) is as before; please send a bug report if PS still does nothing for you.

## 13.0.8

- **Play: bug reports say what the PS5 sent your DualSense (#1009, #1013).** For each Remote Play session the report now counts the trigger effects, haptics, rumble and light bar colour the PS5 sent, any that did not reach the app's page and why, and the PS5's own Vibration Intensity and Trigger Effect Intensity settings as it reports them (with these off, the controller is asked to do nothing with what comes). The app's log notes those settings too. This shows whether game effects are missing because the PS5 does not send them or because they get lost on the way.
- **Linux: Play can use the graphics card from the `.zip` (AppImage) too (#996).** The AppImage carries its own video libraries, and their part that talks to the graphics card could not use the computer's own video driver on most systems (Arch, CachyOS, SteamOS-like PCs, Fedora), so Remote Play's picture was decoded on the processor even with everything installed. The app now uses the computer's own driver library when it has one, so the graphics card's decoder can be used. Set `PS5UPLOAD_SYSTEM_LIBVA=0` to go back to the old way.
  - The bug report now says which decoder really decoded the picture (graphics card or software, and its name), and the app's log says it when the picture starts. Before, it showed "hardware" whenever the graphics card had been asked for, even when the system had none to give.
  - The FAQ entry "Play on Linux decodes without the graphics card" says what to install for your system and how to check.
  - Not yet tried on the reporter's PC: please send a bug report after playing.
- **Play: a refused stream is said once, in your language (#1016).** When the PS5 refused Remote Play while starting a game on the stream, the reason showed twice: in the error card (in your language, with the PS5's code) and again over the picture, sometimes in English. Now only the error card says it. The other notes over the picture ("Connect to … first", "the helper is not running") now always follow the app's language too.
- **Play: when the PS5 refuses Remote Play, what to check first (#1016).** The error card now says, when it is so: that PS5Upload's helper is not running on that console (with Send helper, then Try again); that the console was not answering a few minutes ago and may still be starting up (if it keeps refusing, restart it fully, not rest mode); or which console Play is set to when another saved console is the one answering (with a button to switch). The PS5's code still shows. Bug reports now list each refusal with its code, whether the helper was up, how long since the console last did not answer, and which saved console it was (no addresses).
- **No PS5? You can still join or watch a friend's Play Room in the app.** Only the host needs a PS5. The first start no longer leaves you only with Add a PS5: **I only want to join friends** takes you to Play's Rooms, and with no PS5 added Play opens on Rooms (with Join with a code/link one tap away) instead of a greyed-out Start. The next start opens Play again rather than Add a PS5. The FAQ explains what you need on each device.
- **When the PS5 stops answering right after the helper is sent, the app now notices and says what to do (#1006, #1016).** In two reports the console went completely silent right after a helper update. The cause isn't known yet; this release does not fix it, it makes it visible and makes the next report useful. If the PS5 stops answering within about a minute of a helper send, the Connection screen (and a notification, if you are elsewhere) says so: restart the PS5, run the jailbreak, then send the helper again, and send a bug report if it happens again. The bug report now carries what happened (the helper versions, the console's firmware and model, how long after the send it went quiet, which other payloads were running, and whether the send was automatic), never an address. After such a silence the app doesn't send or offer the helper to that PS5 by itself until you send it yourself or 30 minutes pass.
  - The minute after a helper is sent, nothing in the app connects to the PS5's payload loader (port 9021) any more. 13.0.7 already held most checks back, but the health check Home runs by itself, the port check, the Connection check and the network scan still could (a report showed one 50 seconds after a send). They now say "not checked" for the loader in that minute instead.
- **Helper update notice: one more line.** It now says that updating replaces the helper on the PS5, and to finish a game or a transfer first.
- **PS5Upload Play install without the helper running** now says to send the helper first, instead of a general failure (#1016).

- **Play setup guide: a region-locked console's rule, confirmed (#971).** On a PS5 locked to a region or a language (reported on a Japan model), change a user's account information (the account ID, the offline sign-in) only while the console is in the language it was sold with; in another language the PS5 removes the user. The Play setup steps and the FAQ now say so plainly, with what to do.
  - The app now shows it before the offline sign-in too.
- **Play Rooms: people can watch without taking a seat.** A room now has two numbers: players (up to 4, as before) and viewers (0 to 4, 2 unless you change it). A viewer sees and hears the game but has no controller, so a room that is full of players can still be watched. A viewer gets in the same way a player does: with your invite, the room's password, your "people I've played with" rule, or your yes when they ask ("wants to watch"). You can move someone from a seat to watching and back without them reconnecting, and remove, block or mute a viewer like anyone else. Viewers can chat; they only listen in voice unless you let one talk.
  - Viewers never cost the players anything. Players are always served first; a viewer on a slow connection skips ahead by themselves and cannot hold anyone else up. A viewer joining or falling behind does not make the PS5 send a fresh full picture (which blurs everyone's picture for a moment): they simply start at the next one that comes, and if none comes for 3 seconds one is asked for all waiting viewers together, at most once every 10 seconds.
  - If a player's connection starts to struggle, the newest viewer's picture is paused with a note ("paused to keep the game smooth"), then the next one if it goes on; they come back one by one once the players have been fine for a while. You can also pause and resume viewers yourself.
  - Nothing a viewer's device sends can reach the console: controller input and picture requests from it are dropped in PS5Upload itself.
  - For the person watching: the Rooms list shows both numbers ("2/4 players · 1/2 viewers") for a room that takes viewers, an "Ask to watch" button beside "Ask to join" (the main button when every seat is taken: "Full. You can still watch."), and a "Can watch" filter. The guest page and the app offer "Ask to watch" too. While watching there is no on-screen controller and your controller and keyboard stay yours; the page says "Watching", tells you when your picture is paused and why, and shows the mic only if the host lets you talk. "Ask for a seat" tells the host you would like to play (once every 30 seconds, and only while a seat is free); when the host gives you one, the page turns into the player's view right away ("You have a seat now: Player 3").
  - In the app: "Viewers" (Off, 1 to 4) sits beside the other room settings, and your room lists players and viewers as two groups with their counts. Each viewer shows whether they are watching or paused and why, with pause and resume, let them talk, mute, remove, block, and "Give a seat" when one is free. A player's menu has "Make a viewer". Someone who asks to play can be answered with "Let them watch". The first time you let people watch, the app reminds you once that a viewer sees everything on your PS5's screen, home screen and messages included.
  - PS5Upload Play on a PS5 can watch too. A room that takes viewers shows "1/2 watching" beside the players, and its card offers "Watch" beside "Ask to join" (press ← → to pick; when the seats are full, ✕ watches). While watching, the picture and sound fill the TV with a small "Watching" label, and the controller only opens the app's Room menu: it never reaches the game. A paused picture says why, calmly, and comes back by itself. When the host gives you a seat the TV says "You have a seat now: Player 3" and your controller starts playing; moved back to watching, it stops.
  - On the host's PS5, My room lists who watches apart from the players, with a paused or reconnecting note. You can answer "wants to watch", set how many people can watch, pause or resume one viewer or all of them, let a viewer talk, give a viewer a free seat, move a player to watching, and remove a viewer. With an older PS5Upload on the computer none of this shows. Not tried on a PS5 yet.
  - When a viewer asks for a seat, the host sees it: on that viewer's row ("Asks for a seat"), over the picture ("Vic is watching and asks for a seat"), and as a notification when you are on another screen; on the host's PS5 it shows at the top of My room. Answer with "Give a seat" (the lowest free one) or "Not now": the viewer is told "The host said not now" and can ask again after 30 seconds.
  - "Make a viewer" (and "Move to watching" on the PS5) is only offered for a player whose app can watch, instead of failing with "too old" after you pick it.
- **Play Rooms: more friends get through, and a failed join says why.**
  - **Connection check.** Settings › App › Play Room has a new **Connection check**. It says whether friends on other networks can reach this computer: Open, Moderate or Strict, with what to do (turn on UPnP on your router, or forward the UDP port it names). It also says whether your router opens ports by itself, whether IPv6 works, whether this computer's firewall blocks PS5Upload (and what to allow), and whether the port you chose is taken by another program. It runs by itself when a room opens. It only looks: nothing on your router or computer is changed.
  - **One open side is enough.** A friend who joins with the PS5Upload app has their own router asked for a port too, so they can reach a host behind a strict router. Before, only the host's router was asked. The port is opened only while they play and closed when they leave. A friend in a browser can't do this (a web page isn't allowed to ask the router).
  - **A port you forward by hand is used.** If you forward the UDP port shown in Settings to your computer, friends are now told to try it even on a router that hands out a different port for every connection.
  - **IPv6.** Where the router supports it (PCP), PS5Upload asks it to let the game's port in over IPv6 while a room is open. When both sides have working IPv6, the connection uses it.
  - **Why a join failed.** Instead of one general message, the friend's page and your room now say what was in the way when they can tell: this network blocks the kind of connection games need, both routers are strict, the host's computer firewall, and so on, each with what to try. A bug report carries the kinds of addresses each side had and the outcome, never an address.
  - **Rooms list: "Works with my connection".** In the app, when your own check says Strict, a new filter keeps only rooms whose host has an open port. A room's Details show the host's connection (Not known for hosts on an older version). The website's Rooms page has no such filter: a browser can't run the check.
  - Ports opened on a router are now given back when PS5Upload quits, not only when the room closes.
  - The FAQ has a new entry: "A friend can't connect to my room. What can I do?"
  - Still not possible: two strict routers with no open port on either side, and a network that blocks the connection altogether. Nothing relays the game. Tailscale on both sides gets through, and the messages say so.
  - Not tried on a real router or on Windows yet: the checks were made against test routers and test servers.

- **Play Rooms: cards in the Rooms list show the game's cover as a blur instead of a letter.** The host's PS5Upload turns the cover it already has for the game into a tiny description of a blurred picture (24 bytes: the overall colour and a few soft shapes) and puts it on the room's card. The Rooms list on the website and in the apps draws the blur from that; the picture itself is never sent. In the app, a game you have on your own PS5 shows your own sharp cover. A host can turn it off: "Show the game's cover (blurred) in the Rooms list" in the room's settings, on by default, and only used for a Public room. Covers appear once the host, the rooms service and your app or the website are all on this version; until then a card keeps its letter. PS5Upload Play's Rooms list on the PS5 still shows no covers. Not tried on a PS5 yet.
- **The join page opens faster on phones.** The page a friend opens from your invite now carries only their language instead of all 21, so it is about a quarter smaller and shows up sooner on a slow mobile connection.

## 13.0.7

- **Play Together: leaving frees your place at once.** A friend who pressed Leave could stay listed as "reconnecting" for a minute, holding their seat, and showed up as "Sam (2)" when they came straight back.
- **Remote Play: fewer one-second freezes at 1080p60 (#996).** When the app was busy for a moment, several frames reached the video decoder at once, and the app threw away everything up to the next full picture, which froze the game for about a second, even on a perfect network. It now waits a moment to see whether the decoder catches up by itself, and only skips ahead when it really cannot keep up. A bug report now also says how often that happened and in what form the decoder gives its pictures, which shows when a computer decodes without its graphics card.
- **Controllers in Remote Play:**
  - DualSense trigger effects come back after the controller drops out for a moment (a loose cable, a Bluetooth gap). The app used to forget the effect the game had set, so the triggers stayed loose until the game changed them again (#1009, #1013).
  - If the app misses your DualSense at Start while the page already sees it, it looks again for up to two seconds before starting without trigger effects and haptics. A start with no DualSense is not slowed down.
  - A DualSense that is found only after the stream started now gets a message: stop the stream and start it again to get its trigger effects and haptics. Before, the session quietly ran without them.
  - A bug report now says whether the session had DualSense effects and why not, how many trigger effects, haptics and rumble messages came from the console and reached the controller, and how often the controller dropped out. The controller readers' own messages are in the log too.
  - Linux: a Stadia controller's L2 and R2 work, and so do other controllers that report their triggers the same way. Buttons the app had no place for (a capture or assistant button, back paddles) now show up in Play › Settings › Controllers › Map Buttons, so you can give them a job (#1010).
- **Sending the helper:** the app no longer checks the PS5's payload loader (port 9021) while a helper is being sent, or in the minute after while the new helper starts. Before, background checks could open a second connection to the loader in the middle of the send. The engine log now has a line for every connection the app opens to the loader, with what it was for. (#1006)
- **Offline sign-in for Remote Play:** when the sign-in payload crashes on the PS5, the app now says so and what to try (run it with only one kernel patcher loaded, or restart the PS5 and try again). It used to say only that the sign-in data did not appear. (#990)
- **Setting an account ID:** a warning for consoles from a region-locked market (such as Japan) whose system language was changed with a plugin: switch the console back to its original language first, or the user can disappear from the PS5. Shown before the ID is set and at the account step of Play setup. (#971)
  - After an account ID is set, the app reads the PS5's users again. If the user it was set for is no longer on the PS5, or the PS5 did not keep the ID, Accounts and Play › Set up now say so, with the one known cause (a console whose system language was changed away from the one it was sold with, for example Japan models) and what to do: switch the PS5 back to its original language, create or pick the user again, set the ID again. The note also shows after a restart, and stays until you press OK.
  - "The PS5 refused the pairing (80108b03)" now lists this cause too, and the pairing step of Play › Set up has a link that opens the account ID step.
  - The FAQ has a new entry: "Pairing refused (80108b03) on a console whose language was changed".
- **Screenshots: several at once as PNG (#1008).** Selecting screenshots now shows "Convert N to PNG" beside "Convert as". It downloads each one and writes it as PNG in the kind you picked, the same as the Convert button on a single screenshot. Before, the only button for several was "Download N", which gave the PS5's own .jxr files whatever "Convert as" said. "Download N" is still there for the files as they are. One file that fails no longer stops the rest, and the message at the end says how many were downloaded, converted and failed.
- **The Capture button works again when a picture on the screen cannot be read (#1008).** A cover or thumbnail the app could not load a second time made the whole capture fail, and the log only said "[object Event]". That picture is now left blank in the capture, and a failure is logged in words.
- **Console tabs at the top of the window (#1011):**
  - Put them in the order you like: drag a tab with the mouse, or open the small arrow on the tab (or right-click any tab) and choose Move left or Move right. The order is remembered.
  - Remove a console from the same menu. It asks first, as on the Consoles page.
- **Save Data: a clearer message when a save is still open.** "A save is open in Save Data. Close it first." now says what is open, where it was opened, and which button closes it, in every language.
- **Save backups:**
  - Two PS5s that back up into the same folder (a NAS share, a shared backup folder) no longer delete each other's backups. "Versions to keep" used to count both consoles' backups of a game together, so one PS5's new backup could push out the other's, most of all for emulator saves, which have the same name on every console. Each PS5's backups now go in a folder of their own inside the game's folder (`PS5-…`), on this computer, on a network share and on a PS5 drive, and "Versions to keep" counts and removes only that console's. Backups made before this stay where they are and still show and restore from every console. An older backup is removed by "Versions to keep" only when it says which PS5 made it; the ones that don't say are left as they are (the log says so once), and you can delete them by hand. A PS5 that can't say which console it is (Remote Play is off) keeps its backups where they were, as before.
  - A save is backed up again after the PS5's clock was wrong. If the clock was ahead when a save was backed up and was set right later, saves played after that looked "older" than the last backup and were never backed up again; a save stamped far in the future also waited until your computer's clock got there. A save now counts as changed whenever its time or size differs from what was backed up, earlier or later, and after one backup it is quiet again. The same goes for the computer's own clock: backups to a network share and save sync no longer wait for a date that was written while the clock was ahead.
- **New: Restart home screen.** When the PS5's home screen is frozen or drawn wrong but the helper still answers, Connection › PS5 power has a "Restart home screen" button. It asks first, then asks the home screen to close; only if it is still there a moment later is it closed for good, and the PS5 starts it again by itself. A game that is running may be interrupted. It is refused while a package installs or a game is being started, added or removed, and for 30 seconds after the last restart. This is new and not yet checked on every PS5 system version: if the screen stays black afterwards, restart the PS5. It needs the helper of this version (an older one says "update the helper").
- **USB Ethernet adapter: "Large packets", a new experimental switch for more speed (#986).** It is off unless you turn it on, in Settings › This PS5 or on the console's own page. With it on, the adapter uses 9000-byte packets and lets its chip check incoming data, which is less work for the PS5 on 2.5G, 5G and 10G adapters. For the speed, "Jumbo Packet" or "Jumbo frames" (9000) must also be on for your computer's network adapter and on the switch between them; a computer without it keeps working at the normal size, but a switch in between that drops large packets makes transfers through the adapter stall. We have not been able to test this on a console yet, so turn it off if transfers stall. Changing it restarts the adapter's connection. If the adapter does not accept the setting it carries on as before and Settings says so. With the switch off, nothing about the adapter changes. The packet size in use and its counters are shown in Settings and are part of a bug report.
  - The Rooms page on the website can be scrolled on a phone. It was cut off at the first screen, so the first room's buttons could sit under the browser's bar with no way to reach them or the rooms below. The page a friend opens to join, and the controller page, scroll too when a small or sideways phone can't show a whole step.
  - When the Rooms list can't be loaded, the page says why: you're offline, the list is busy, it refused the request, it has a problem, or it can't be reached. A short code under the message (like "timeout" or "http 403") can be copied or sent in a screenshot. One failed try no longer shows the error at once: the list is asked again quietly first, then again soon after, and straight away when you come back to the page or your internet returns. The same in the app's Rooms tab.

## 13.0.6

- **Everything opens in your device's language.** The app, the web page of the engine, the pages friends open (join, controller, Rooms), Minion on the console and the website all pick the first language in your device's list that we have, the first time you open them. Before, some of them looked only at the first language, so a phone set to Swedish then German opened in English, not German; the page for a shared link missed Portuguese from Portugal and ignored the language you chose on the website. Chinese goes by script first (Traditional or Simplified), then by region. A language you pick yourself is kept, as before.
- **PS5Upload Play (the app on the PS5):**
  - When the computer you play on or host from is switched off, goes to sleep or loses its network, the app notices within seconds and comes back, or says the game was lost. It used to hold a still picture or show an old room.
  - The phone code on the home screen is opened again by itself when its link to the rooms service dies.
  - The cursor stays on the row you chose when a list changes under it (home, the computer list, the Join list, the host screen, a player's menu). A press right after a row disappears is not applied to the row that took its place, and "More rooms" pressed twice no longer asks to join a room.
  - An invite that arrives no longer moves the cursor onto itself.
- **Friends joining in a browser:**
  - Play Rooms: a short connection drop no longer ends with "Your place in the game was lost" after the host lets you back in.
  - "Play on my PS5" sends a room from the Rooms page to your PS5 (it only worked for invite links).
  - On a Mac, a key no longer stays held in the game after pressing Command.
  - Coming back to the game with the browser's Back or Forward button joins again instead of showing a still picture.
- **Website:**
  - A Share link can no longer show an "Open on this Wi-Fi" button that leads to an address outside your home network.
  - The home page no longer scrolls sideways on the smallest phones.
  - The download list is not empty in the minutes while a new release is being published.
- **Bug reports on GitHub:** a report closed for missing information is read more fairly. A version written as "v13.0.4" counts, a version given in a later comment counts when the form's field had none, and a description in Thai, Lao, Khmer or Burmese counts. A report a maintainer closed by hand is not opened again by a later comment.
- **Go live: your stream key is no longer visible to other users of the computer.** The key used to be part of the command the engine started ffmpeg with, which any user of the same computer can read. ffmpeg is no longer given a site's address or key at all: the engine sends the stream to YouTube, Twitch, Kick, Facebook and custom RTMP servers itself. A custom `srt://` address is the exception and still goes to ffmpeg as it is.
- **From another review of the engine:**
  - When the engine is stopped while it builds an image (exFAT, PFS, `.ffpfsc`), the build first saves exactly where it is. Building the same image again goes on from there, not from up to 1 GB earlier.
  - Checking whether an image can be edited no longer freezes the engine while another conversion runs and a drive is slow to answer (a sleeping USB disk, a stalled network share).
  - A package that finished and passed its check, but whose name was taken by another file in the meantime, is kept as `.pkg.partial` instead of being deleted.
  - Converting on the PS5: an output that was finished and said to be kept is no longer removed right after.
  - A conversion on a system that has no thread left to give now runs anyway, instead of showing as running for ever.
  - A conversion you just started is no longer missing from the Convert screen after a reload at the wrong moment.
  - Copying from a WebDAV server over a slow link (under about 70 kB/s) no longer fails every time.
- **Converting to the PS5 or to a server: a dropped connection during the check no longer deletes the image.** After an image is written it is read back and compared with the game. If the connection dropped during that check, the image was treated as wrong and deleted, hours of writing with it. Now only bytes that really read back wrong remove it. A check that could not be made is tried again a few times; if it still cannot be made the image stays, the job says it was written but not checked, and starting the same conversion again checks the copy that is there instead of sending it again. The same goes for an image built on this computer whose drive stops answering during the check, and for a checked image on a server whose last rename fails.
- **More from reviewing the engine:**
  - Copying a file from a server no longer touches a file of yours that happens to be called `<name>.partial` in the same folder (it was emptied, and removed if the copy failed), and never replaces a file that took the name while the copy ran.
  - "Back up saves after a game closes": the games still waiting to be backed up are remembered when the engine restarts (an update, a reboot). They used to be forgotten, and that backup never ran.
  - Save sync: a status check that took a long time could put an older result over a newer one, hiding a conflict that had just been found. It no longer can.
  - Installing from an FTP or FTPS server signs in a few times, not again for almost every part of the package. Servers that are slow to sign in, or that limit sign-ins, install faster and more reliably.
  - Restoring a game: closing the app while a restore was starting could leave that PS5 "busy" until the engine was restarted. It no longer does.
  - Deleting a package on the Convert screen, and picking a free name for "keep both", no longer hold up the engine while a slow drive answers.
  - A PS4 package and the large files of a converted folder are now saved to the drive before they are reported done; a drive that fails at that last step fails the conversion instead of leaving a file that only looks finished.
  - A PS4 game with more than about 98,000 files and folders is refused with a clear message; its package could be written damaged.
  - A damaged `param.sfo` or a damaged exFAT image can no longer make the engine run out of memory or hang while converting or editing.
  - A PS3 update package on a server or split in parts is no longer listed as the game itself.
  - Extracting from a `.ffpkg` image no longer loses a file when two files in a folder share a name up to the extension.

- **Remote Play with a wheel, pedals or a flight stick plugged in.** With several controllers connected, the stick pushed furthest wins, so a second device with an axis that sits still away from the middle (a pedal or throttle at its end, a lever, a virtual controller) held the stick over and your real controller could not bring it back. Now, while more than one controller is connected, a stick axis counts only once it has moved. Two real controllers used by one player work as before, from each stick's first push, and so do the on-screen controls. One controller alone is read exactly as before.
- **Workshop, Check and finish (#1002) with games in the queue:**
  - Pressed while the queue was getting its next game ready, the check could be taken for that game's build: the game was marked done without being made, and the checked package could be installed in its place. The queue now waits for the check and then makes its game.
  - A queued game whose conversion stopped at Verify goes on once its package is checked: the row turns to done and, if it was to be installed, the install starts.
  - Games queued behind a conversion you started by hand start after it as planned when that conversion is finished by its check.
- **Convert:**
  - A console dump whose conversion was picked up again after the app was reloaded is swapped for its package, as always. The queue installed the package beside the dump instead.
  - Unpacking an archive is no longer given up on after five seconds without an answer from the engine. The app keeps asking for three minutes, as it does for a conversion.
  - Stop says so when the engine could not be told to stop. Before, the press did nothing and said nothing.
- **Auto-loader and Quick bring-up:** your saved playlists are loaded when the app starts. They were loaded only when Payloads › Send was opened, so until then the auto-loader did not run when a console's helper came up, and Quick bring-up sent the helper without the playlists set for before and after it.
- **Restoring a settings backup:**
  - In the desktop app, the theme, the language, the engine address, the save folder, keep-awake and the accessibility choices are restored too. They were written and then put back to what they were when the app reloaded.
  - The Convert queue, the upload queues and the task list are no longer part of a backup, and a restore leaves them as they are. Restoring an older backup removed games queued since, and brought back finished ones as waiting.
  - A restore reloads the app window. When a Remote Play stream or running work would be interrupted, it asks first.
- **Bug reports:** the account IDs kept for Accounts (with each user's name) are left out of `settings.json`, and a Windows user name with a space in it ("John Smith") is replaced whole in file paths. Before, the second word stayed.
- **Save sync:** leaving a game out, or making its first copy, no longer ticks every other save again or forgets which side you picked to keep.
- **Reminders:** Dismiss or Run now on a missed reminder keeps it dismissed. It came back within half a minute, all day.
- **Web UI in a browser:** a page the browser brings back from its own cache after the engine was updated notices it is the older build and reloads itself (never while work or a stream is running).
- **Upload queue and playlists:** when the saved file is damaged and cannot be read, a copy is kept beside it (`upload_queue.json.unreadable`, `payload_playlists.json.unreadable`) before the app starts a new one.
- **Updates:** an update waiting to install when you quit is set up again once a Remote Play stream, a friend's game, a broadcast or a running task has ended. Before, quitting after that did not install it.
- **Linux:** the app starts when it is opened with a file whose name is not valid Unicode.
- **Phones:** in Play's capture settings, Find devices moves below the device list instead of squeezing it.
- **Minion, games on drives and shares: pick one place, and PS4 or PS5 (#1003).** The library was one list of everything on every drive and share. Under the search there is now a button to show all places, this PS5, one of its drives, or one share (your browser remembers it), and **All / PS4 / PS5** buttons where a place holds both. A game the scan could not tell apart shows under All only.
- **Minion, installs and copies from a share:**
  - A scan no longer forgets games when the share drops while it reads them: the last result is kept and the scan says it failed. It used to save a "complete" list with those games missing.
  - A folder with more than 65,536 files copies (it was refused as out of memory), up to 100,000.
  - A leftover of an unfinished copy on a share (`.ps5u-part`) is no longer copied along, where it could take the place of the real file.
  - Removing a queued install that was waiting for another install to finish also removes the package it had already copied to the PS5.
- **Minion, small fixes:**
  - Saves: **Close game** asks first, and warns when friends are in your Play Room, like Home does. It used to close the game on one press.
  - Saves: switching user no longer shows the last user's save size for a moment.
  - Home: pressing Allow on the device that is itself asking now says why nothing happened.
  - Queue: an error line under the queue goes away with your next action, and "already finished" is no longer shown as an error.
  - Clean up: a scan you stopped no longer says "Nothing to clean up" or offers its half list for removal.
  - Cheats: a cheat file named in lower case shows how many cheats are on.
  - Shell: `cp -r` of a folder into itself by a short name (`cp -r /data/x copy` typed inside `/data/x`) is refused instead of filling the drive, and `mv` onto a link to the same file is refused instead of emptying it.
- **"Engine unreachable" shown over an engine that was working, and a Restart that ended a conversion (#1002).** With many saved PS5s that are switched off, the app kept asking each of them for details, every one taking seconds to fail. The app's own check of its engine waited behind those and gave up, so the red "cannot reach its engine" message came up although the engine was fine, and its Restart button ended whatever the engine was doing. Now:
  - The message only comes up when the engine really does not answer. If it answers while the message is up, the message says so and offers no restart.
  - **Restart engine** (in that message and in Settings) first looks at what the engine is running. If anything is, it asks: "A conversion is running. Restarting the engine ends it." Nothing is ended unless you choose it.
  - A PS5 that is switched off is no longer asked for its Tailscale, USB adapter, PS5Upload Play, profiles, running games or sends from other devices. Only the small "is it there" check goes on, less often after a minute for consoles other than the selected one, and everything is read again as soon as it answers.
  - Bug reports now show who stopped or restarted the engine (the Restart button, Settings, a data reset, or the app after a crash) and what was running at that moment.

## 13.0.5

- **Remote Play: a camera that kept turning by itself.** A controller your computer does not recognize is played in the usual layout as a guess. On some of them the right stick's place is taken by a trigger, which rests all the way over, so the camera turned and never stopped; another device your computer lists as a controller could do the same, and your real controller could not stop it. Now such an axis is left out as the right stick after about two seconds. Play › Settings › Controls › Controllers says so and asks you to map the buttons, and shows for each controller what it reports (layout, buttons, each axis), which is also in bug reports. A worn stick that drifts is a different thing: set **Stick dead zones** there.
- **Minion, games on drives and shares (#1001):**
  - An update or add-on kept in a subfolder of a game's folder is found now. The scan stopped six folders down, so a package seven folders into a share was missing and nothing said so. It now looks twelve folders down, and tells you when a share has folders deeper than that.
  - A game, its update and its add-ons are each listed under "What's here" as Game, Update or Add-on with their version. An update kept in a "backport" folder is shown as an update (with a Backport tag), not as a second copy of the game.
  - Search also finds a game by the folder one of its packages is in.
  - Files: a `.pkg` on a network share has **Install**. It goes to the queue, which copies it to the PS5 and installs it, the same as Install in Games.
- **A conversion that stops at Verify no longer loses the package (#1002).** A game that took seven hours to convert ended at its last step with "The engine stopped responding", and the written package was left as a `.pkg.partial` that the next conversion would have deleted. Now:
  - A package that was written in full is kept, also by later conversions into the same folder. Convert shows it with **Check and finish**: only the check runs again, then the package gets its name (and is installed, if that was the plan). It is also found after the app was closed. Deleting it is your choice, with a button of its own.
  - A few seconds without an answer from the engine no longer ends a conversion. The app keeps asking for three minutes, and during Verify it never stops the job, because stopping there deleted the package.
  - When the engine did stop and was started again, the message says so, instead of saying the conversion "was stopped".
  - If you have such a `.pkg.partial` from an older version: don't start another conversion into that folder with the old version (it removes the file). Update first, then open Convert.

## 13.0.4

- **From another full review of the code:**
  - Room passwords: a knock waiting its turn can't wait for ever, whatever happens to the one before it.
  - The Rooms list shows at once from the rooms service while the app's engine is slow to answer (it could sit empty for half a minute).
  - Instant replay keeps to its memory limit when the PS5 stops sending keyframes (a long session could run out of memory).
  - Setting the PS5's clock refuses dates that don't exist (31 February became 3 March).
  - A saved server that could not be written to disk is not kept until the next restart and then lost.
  - Sync and preview of a folder upload name their PS5 like every other upload, never "the default one".
  - A long game search in Chinese, Japanese, Korean or Cyrillic keeps its filter on the rooms service.
- **Remove PS5Upload from this PS5:** the helper is asked once more, after you confirm and before anything is deleted, whether it can go ahead. If the removal still stops after the boot copies of the helper were deleted, the message now names the copies that are already gone and says to run the removal again. Before, it only said it couldn't remove.
- **Imported playlists:** a playlists file from someone else can no longer turn the auto-loader on, and a step's own address is kept only when it is one of your consoles. Any other address is left out (the import says how many), so the step goes to the console you run the playlist on.
- Hardware: after switching consoles, the SMP metadata card shows the new console's numbers and sweep interval, and a new interval is always sent (it was skipped when it matched the one last sent to the other console).
- MCP & API: moving a coding agent's entry to this engine puts the old entry back when the move fails, also when that entry ran a program and had no address.
- Captures: converting a screenshot writes the PNG only into the folder you picked (or the app's own scratch folder), and only the downloaded `.jxr` is deleted afterwards.
- Updates: Cancel during the last step of a download (checking the file) now cancels: the file is deleted instead of kept.
- Updates on Mac and Linux: the script that installs an update is written into a new folder only your user can open, never to a file name others could prepare in the shared temp folder.
- iPhone and iPad: a capture saved to Photos goes through a temp file of its own, so two saves with one name no longer remove each other's file.
- USB autoloader on Mac: sticks and external disks are listed first, and a drive built into the Mac is marked "Internal storage".
- Remote Play: turning the picture back on after the stream ended no longer starts sound and drawing again, and a failed replay export lets go of its decoder.
- PS5Upload Play, hosting: "Remove" removes the person you chose. If they left while the question was open and someone else took their seat, nobody is removed or blocked and the TV says they aren't in the room any more.
- PS5Upload Play, hosting: Unblock acts on the person the cursor was on even when the blocked list changes, asks first, and is for the stream's user or the console's owner only, like the other actions that open a room up.
- PS5Upload Play, Room menu in a game: tell the host (△), volume (←/→) and mute (□) go to the person highlighted, also right after someone joins or leaves. The cursor no longer ends up on nothing when the list gets shorter.
- PS5Upload Play no longer stalls for several seconds when you leave the host screen, press "Try again" or go Home while it is still connecting to a computer that doesn't answer.
- PS5Upload Play: empty or oversized video pictures from a host are dropped and the picture starts again at the next full frame, instead of the video decoder being rebuilt again and again. Changing the video format no longer leaves memory behind.
- PS5Upload Play: a room's name, a host's name, a game's title and the names of people asking, playing or blocked can no longer make the app draw its own words (as chat lines already couldn't).
- PS5Upload Play gives the microphone back while the app is in the background, and takes it again when you return.
- Minion › Settings › Tailscale: a device that is turned away later ("tried to reach this PS5") now shows up without reloading the page, and Create (refresh) reads Tailscale again.
- Minion: after the helper restarts (the "reload" banner), Fan, Devices and Cheats stop asking the PS5 every few seconds.

## 13.0.3

- **Saving and importing files:** the app only writes an export (settings, logs, a bug report, a screenshot) to a place you picked in the save dialog or to its own Downloads folder, and only imports a `.json` file you picked. Before, it wrote wherever the page asked.
- **Shell on the PS5:** `rm -r` and `chmod -R` no longer go into a save, image or drive mounted inside the folder (deleting a folder could empty a mounted save). `find`, `grep -r` and `du` stop after 30 seconds and say so, instead of holding up every other request to the PS5 for as long as they ran.
- Unpacking a compressed image no longer removes someone else's `.part` file when it stops before it starts (no room, or a place it may not write).
- **Set up Play: the offline sign-in step waits for the restart (#971, #990).** The sign-in only works after the PS5 restarts, but the step ticked seconds after it ran and the list moved on to "Allow" and "Pair", which the PS5 then refused (80108b03) with Enable Remote Play still greyed out. The step now stays open and says "Restart the PS5 now" until the console has restarted.
- After pressing Sign in, the app reads back what the sign-in left on the PS5. If nothing appeared, it says so instead of "ran".
- If the user you set up is gone from the PS5 after the restart, Set up Play now says so and what to do, instead of quietly starting over on another user. Signing in a user that is not the PS5's first one shows a warning first: on the console this was reported from, that user was gone after every restart. Not yet tried on a PS5 by us.
- After a restart where the PS5 did not keep the sign-in, the step says so and shows what the PS5 holds. A bug report now carries these readings for every user on the console (no names or account IDs). The restart check and these readings need the helper from this version: send it again from Connection.
- **Faster check after unpacking a game to a folder (#991):** Workshop's read-back ("Full verification" most of all) read the source and then the new folder, one file after the other, so it took several times as long as the unpacking before it. It now reads both at the same time, several files of the folder at once. In our tests the check went from about 710 MB/s to 2,000 MB/s on a fast drive and now takes about as long as the unpacking did. Every byte is still compared. On one slow hard disk that holds both the source and the folder the gain is smaller: the disk sets the speed there.
- **PS5Upload Play no longer freezes when you leave a screen and come straight back.** Going from the home screen or "Which computer" and back within a few seconds could hang the app for good. Leaving the rooms list, looking again for computers, or starting a new join while the last one was still connecting could also stall the screen for several seconds. None of these wait any more.
- PS5Upload Play asks before it forgets: "Forget remembered computers" in Settings and △ on a remembered computer now say what goes (pairing and Play again) and wait for a yes.
- PS5Upload Play keeps its secrets to itself on the PS5: the files with pairing, Play again passes and the "back to game" token can be read by the app only (they were readable by other apps on the console).
- Play again and invites go only to the computer they were made for: a device on your network that answers with the same name is no longer tried.
- A room password typed for one room is never sent to another room joined later.
- Two controllers on one PS5: when a player signs out and someone else signs in, the new player's controller no longer moves the first player's character.
- Room chat in PS5Upload Play: a line or a name can no longer carry hidden characters that made the app draw its own words or flip the text.
- Minion: the queue, Processes and the USB adapter switch no longer flash back to the old state right after Cancel, Clear, Stop or a switch.
- Minion: if the helper restarts while PS5Upload Play is installing, the card says the console stopped answering instead of showing "Installing" for ever.
- Minion › Processes: Stop only stops the process you chose. If it ended while the question was open, you are told it had already stopped (the console could reuse its number for another process).
- Play Room: what you set on "Create a Play Room" for one PS5 (name, password, Public) is used for that PS5's room only. After a stream that didn't start, the next room, on that PS5 or another, no longer opened with those settings. The form keeps what you typed per PS5, starts from that PS5's own last room, and no longer puts an older language or region over a newer one.
- Play Room settings: leaving the name field without typing no longer writes an old name over a newer one, and "Your name" is checked there as it is when you create a room. In Settings › Play Room, a switch the engine refuses goes back to what it was.
- Report a problem: the crash report zip made with one click now has keys, passwords, addresses and your user folder's name taken out, as the full bug report has.
- Bug reports and logs hide more: any field named like a key, token, password or invite (not only the ones PS5Upload knew by name), the user and password in an address like `smb://user:password@nas`, invite and token values in links, and IPv6 addresses written without brackets.
- Games: Stop on a move pressed in its first moment is no longer lost (the copy ran to the end and the original was removed). An error that only has the word "cancelled" in a folder's name shows as the failure it is.
- Save backups to a network share: unticking one user while "every user" was on no longer stops backing up the users of your other PS5s. Only that user is left out.
- An install that could not be confirmed (the job was lost, or the PS5 fetched nothing) shows in Activity as unconfirmed, not as done.
- Saves: making a backup zip only reads the temporary folder the app made for it.

## 13.0.2

- **Play Rooms: who is a friend is checked, not claimed.** When you let someone in from your invite, their device keeps a secret pass from your PS5Upload. Only a device that shows that pass is marked "Played with you before" on its ask (with when and which game, when known). Everyone else who finds your room by themselves is marked "New here", and someone using a friend's name without the pass is marked "Not the <name> you played with". The marks show wherever you answer an ask: the app, the web UI, over the picture and in PS5Upload Play. Friends joining from a browser or the app get a pass now too (it was PS5Upload Play only).
- A friend's pass no longer lets them straight into a room that was closed: when Play again opens your room for them, you are always asked.
- **Your name in rooms.** A room's default name used your computer's name ("DESKTOP-4F2A1C's room", "Android device's room"). It now uses your name: set "Your name" where you create a room. Until you do, PS5Upload uses the owner's name when your computer's name has one, or else a friendly name that stays the same on that install. Guests see you under that name too.
- **Room settings stay.** "Create a Play Room" now opens with your last room's settings filled in (name, size, who can see it, password, approvals, chat, voice and the rest), so one press opens the same room again. Before, the form always showed a new private room while your last settings, a saved password included, were used anyway. A saved password is now shown as saved and can be removed there. Lock, mutes and "not back in this room" still end with the room.
- **Rooms list on phones:** the Rooms tab could say "Can't reach the rooms list" while the rooms service was fine, until you left the screen. The app now asks again, and asks the rooms service directly when the app's engine can't reach it.
- "Join with a code/link" showed twice on the Rooms tab; it's the Play tab now. Refresh and Try again start from the first page of rooms.
- With your own rooms service set in Settings, a room picked from its list is joined there (it went to the default one). Game searches in other alphabets keep their filter.
- A room's details no longer fail to open when the game's name has "::" in it.
- Room passwords: guesses sent all at once from one place are counted one by one, so the lockout after too many wrong ones holds.
- **Remote Play on Linux at 1080p:** on some PCs the picture fell back to a slow way of drawing that dropped half the frames and made the sound stutter, while 720p was smooth (#996). The app now tries a faster way to read each frame first. Not yet tried on an affected PC: if 1080p still stutters, please send a bug report; it now says how many frames arrived and how many were shown.
- **Faster copies and installs from an NFS share (#992):** reading a NAS over NFS went one small piece at a time with a needless wait on each, about 1.5 MB/s however fast the network was. It now reads many pieces at once at the largest size the NAS allows. On a phone, its Wi-Fi still sets the top speed.
- A running install from the queue can be stopped from Activity on every screen, the phone too (⋯ on its row). It asks first, as the queue does.
- The website's Rooms page links back to the site and, when no rooms are open, to the download so you can host one.
- **Safer and tighter (from a full review of the code):**
  - PS5Upload Play no longer trusts oversized lengths or odd names from a rooms service or an invite link.
  - Minion's queue file can't be torn by two saves at once (items could go missing after a restart).
  - Moving a folder from the PS5 to a server stops, and keeps the PS5 copy, when two files differ only in capital letters and the server would keep just one.
  - A file list that sends two files to the same place on the PS5 is refused instead of quietly sending one.
  - An install resumed after the app restarts is dropped if its package file was replaced meanwhile.
  - A cancelled read from an NFS share can't confuse the next one.
- **Rooms list keeps itself fresh:** on the website and in the apps, the list of rooms now has a clear **Refresh** button and says when it was last updated ("Updated just now", "Updated 2 min ago"). It also refreshes on its own about once a minute while you look at it, and when you come back to it.
- **The website's Rooms page on your Home Screen:** add it from your phone's browser menu and it opens like an app, named Rooms, with the PS5Upload icon. The page has the PS5Upload logo at the top, and a link to it shared in a chat shows a proper preview.
- **Docker / self-hosted web UI on your Home Screen:** added to a phone's Home Screen it opens in its own window, with a **Reload** button in the top bar on phones too. After you update the Docker image, a window that was left open reloads itself to the new version (not while a transfer or stream is running). Behind a reverse proxy with a path prefix, the Home Screen icon and name are found too.
- Minion: Games › Library has a **Network shares** button that opens Files at your saved shares, where you add one, or press ⋯ (△) on a share to edit or remove it (#994).
- Play Together: when a friend's controller does nothing on the PS5 (reported on "Who's using this controller?" on a PS5 on 4.03), the log and the bug report now say whether their presses reached your computer and whether the PS5 took or refused them. A refused press no longer makes the app set up their controller again and again.
- Play Room voice: closing the room panel while the browser still asks for the microphone no longer leaves the mic on with nothing showing it. Push-to-talk lets go when you switch to another window or tab, and holding ` to talk no longer presses Create on the PS5.
- Play Room: Remove takes out only the person you asked about. If they left and someone else took their seat while the question was up, nobody is removed.
- Upload queue: cancelling a row you started by itself no longer starts the rest of the queue.
- Updates: "Check now" with an update already downloaded keeps it (and "installs when you quit") when the check fails or finds nothing newer. A later pre-release of the same version (rc2 after rc1) is offered.
- Convert: a queued Convert & install for another console is checked against that console's firmware, not the one on screen. A password entered for a .rar while the queue was stopping now runs.
- Add a PS5: an address that couldn't be added stays in the box to fix or try again, and an old scan's results no longer show up after you reopen the sheet.
- Games: Send, Convert and Check copies act only on the selected games you can see; a filter or search no longer leaves hidden ones in the selection.
- Files: dragging rows in from another tab or the other pane no longer moves this folder's items of the same name, and the drop highlight clears when a drag is let go elsewhere.
- Remote Play: the delay numbers are right again straight after a reconnect.

## 13.0.1

- The self-hosted web UI (Docker) image is back: 13.0.0's web UI image didn't build, so `docker pull` still gave 12.6.46. Nothing else changes from 13.0.0.

## 13.0.0

**Help us test**
- 13.0.0 brings a lot that runs on the PS5: Play Rooms, PS5Upload Play, Minion's queue, save sync, freeing space while extracting and the USB adapter. They have been tried on only a few consoles, so your reports matter. If something goes wrong, open **Bug Report** in the sidebar, save the zip and post it on GitHub (the "Remote Play, Play Room or PS5Upload Play problem" form asks the useful questions) or on Discord. For a Play Room, make it on the computer or phone that hosts the room.
- Bug reports now carry the Play Room's state (listed or not, locked, how many are blocked), PS5Upload Play's connection (paired, connected, app version) and the USB adapter's state: counts and states only, never chat, names or addresses.

**Terms, privacy and credits**
- About › Disclaimer, Minion's About and Rules & responsibility, and PS5Upload Play's new Terms & privacy screen (△ on Rules & responsibility) say plainly: PS5Upload is unofficial and not affiliated with Sony, comes with no warranty, and isn't liable for lost data, damage, bans or account actions; you're responsible for what you install, copy and share; what stays on your devices and what the Play Rooms hub briefly sees; donations are voluntary gifts; and where legal or takedown requests go. The Play Rooms notice adds how to stay safe. Thanks & Support, the USB adapter settings, the first-run screen, the join page and the website say their part too. [DISCLAIMER.md](DISCLAIMER.md) has the full terms.
- The credits now include everything PS5Upload Play and the tailnet core build on, and PS5Upload Play carries the license texts of the code inside it.

**PS5Upload Play: a PS5 app to play together**
- **Join a friend's game on your own PS5.** PS5Upload Play runs on the PS5 and plays a friend's Play Room full screen with your own controller: picture, sound, rumble, and chat and voice with the DualSense mic. Several controllers on one PS5 can each be a player.
- **Find games with no typing:** a friend's room on your network, Play again with people you've played with, rooms your friends opened, the public Rooms list, an invite sent to your PS5, or scan the QR code on the TV with your phone and tap "Play on my PS5". A 6-character code and an address still work.
- **Host from the couch** on your own PS5: who's asking (let them in or not), who's playing, the invite code and QR code, your room's settings.
- **Install it from ProsperoStore, or from PS5Upload** (Settings › This PS5, the Play Room screen, or Minion on the PS5), which also updates and removes it; either one can update the other's copy. Thanks & Support, the controls and Rules & responsibility are in its Settings.

**Play Rooms**
- **Your Play Together is now your room.** Keep it Private (only people you invite), make it Friends (people you've played with see it's open) or Public (anyone can find it in Rooms). Changing who can see it never removes anyone, and your invite links keep working.
- **An optional password** for people who find your room. Five wrong tries and they wait 10 minutes.
- **You still decide who plays.** People you've played with can get in without asking (you can turn that off); the password can let people in too, if you want.
- **Host controls:** remove someone (and keep them out of the room, or off this computer), move players between seats, give Player 1 and take it back, lock the room, close it (it asks first while friends are in).
- **Names are unique in a room.** Two "Sam"s? The second is offered "Sam (2)".
- **Details before joining:** who's playing, the game, the picture quality and how long it's been going. Never anyone's address.
- **People from the public list never get your PS5 user,** and PS & Create stay off for them.
- **Friends keep their controllers** while your stream restarts: nobody picks a user again.
- Minion and PS5Upload Play show the room the computer is hosting.
- **Rooms:** find public rooms and your friends' rooms in Play › Play Room › Rooms, on the website's Rooms page, or in PS5Upload Play, with the game, players, room size, a lock for a password, and a ping before you join. Filter by game, space, language and more.
- **Chat and voice in the room.** Quick messages and short text (quick messages only in public rooms, unless the host changes it), and voice (push-to-talk in public rooms, open mic allowed in private ones). Your mic is off until you turn it on; the host can mute anyone or turn chat and voice off. Nothing goes through our server and nothing is kept. Before the first chat, voice or public room, each app asks you to accept the room rules.
- **Each player's ping** and the way they play (Home network, Tailscale or Internet) with a word for how good it is: Excellent, Good, Playable or Poor.

**Play Rooms: friends keep playing**
- **The app asks before ending friends' game.** While friends are in, stopping Remote Play, putting the PS5 in rest mode, restarting or turning it off, closing or switching the game, and replacing or stopping the helper first ask "Friends are playing on this PS5. Stop anyway?" with their names.
- **Friends keep playing when your phone sleeps or you close the app.** The game goes on for up to 4 hours without you, then ends as before.

**PS5Upload Play pairing**
- With the helper running, PS5Upload Play pairs with PS5Upload by itself: no code to type.
- Without the helper, PS5Upload shows the code from the TV and you pair with one click. Typing the code still works.
- A PS5 that gets a new address stays paired. If PS5Upload can't tell it's the same PS5, it asks you to confirm with one click.
- PS5Upload Play finds the computer that runs your PS5 by itself, and can tell an old helper from a missing one.

**USB Ethernet adapter on the PS5 (experimental, #986)**
- **Faster transfers with a USB 2.5G, 5G or 10G network adapter.** Plug one with a Realtek RTL8156B (2.5G), RTL8157 (5G) or RTL8159 (10G) chip into the PS5 and connect it to your network. PS5Upload starts it by itself and gives it its own address; transfers from your computer go through it whenever your computer can reach it, and through the PS5's own network otherwise, without you doing anything. The PS5's own network setting is never changed.
- **See whether it's working** in Settings › This PS5 › USB Ethernet adapter (and in Minion's Settings): the chip, the link speed, its address, the data it carried, and whether this computer uses it. A transfer says "Via USB 2.5G adapter" or "Via console network". You can turn it off there, or give it a fixed address for a network without a router handing out addresses.
- Experimental: not yet tried with an adapter on a PS5. If it stops working, unplug the adapter and plug it back in. It pauses while the PS5 rests and starts again after.

**Controllers**
- **Stick dead zones per controller (#973).** A stick that moves by itself (drift) gets its own dead zone in Play › Settings › Controls › Controllers › Stick dead zones, with a readout of where the stick rests. It applies in Remote Play, Play Rooms and the phone pad. Thanks, elBarto.

**Thanks & Support everywhere**
- Minion and PS5Upload Play have the same Thanks & Support page as the app, from one supporter list.

**Minion queue (#982)**
- **Queue game copies and installs on the PS5.** In Minion, Install and Copy to the PS5 in the Library, and Add to queue in Files (a package, or anything on a network share), add to a queue that runs one item after another, with Minion closed too. Home shows the queue: what runs now with its speed and time left, then what waits in order, with Remove, Move to top, Pause and Clear finished. A failure doesn't stop the rest; it stays listed with the reason. An install waits while the PS5 installs something else. The queue is kept on the PS5: if the helper restarts during an install, the queue pauses and says so.
- A game's page shows only its own copy or install, and other games can be copied or installed while one runs. The app lists what waits in the PS5's queue too.

**Transfer speed everywhere (#981)**
- **Minion shows how fast a copy goes.** A copy from a network share (NAS), a copy or move on the console, an extract, an install, an upload from your phone, a check and a conversion now show the current speed (MiB/s), the time elapsed and about how long is left, next to the percentage. "Stalled" appears when nothing has moved for 15 seconds.
- In the app, the same figures for a download through Files or Games, a library move, a link download, a decompress or extract, an archive unpack, the console backup, a restore to the home screen, the app update and the speed test. A task started on the console counts its time from when it started there. The Activity panel says "Stalled" too, and a staged install's speed no longer reads nothing and then jumps.

**Files**
- **Delete the archive as it's unpacked.** Extracting on the console can now free space as it goes, so a game needs about its own size of free space instead of the archive's and its own. A split archive (`.part1.rar`, `.7z.001`, `.zip.001`…) loses each part as soon as everything in it is unpacked; the dialog says how much less space that needs. The whole archive is checked first, so a damaged one is found before anything is deleted. A single-file or solid archive is deleted once everything is out. Off unless you turn it on, since the archive can't be used again; if it stops part way, everything unpacked so far is kept. Convert shows how much less space its own "Free the archive's space" option needs, and keeps a solid multi-part RAR whole until it's all unpacked.

**Save sync**
- **Keep a game's save in step between two PS5s.** In Saves › Save sync, turn on "Keep this game's save in step" for a game. After you close it on one PS5, its save is copied to the other, as long as the game isn't running there and that save hasn't changed since the last sync. If both changed, both are backed up and you choose which to keep; nothing is overwritten without asking. A PS5 that's off or resting gets the save when it's back (it's only woken if you turn that on). Each game shows In step, Waiting, Conflict or Can't sync (with the reason), and has **Sync now**. The save that gets replaced is always backed up first. PS4 saves can't be kept in step: they can only go back to the same user on the same PS5.
- **A game the other user hasn't saved yet.** Save sync shows **Copy to <console> (<user> has no save yet)**: the save is copied there once and made theirs, and nothing there is replaced. After that it's kept in step like the others. When it can't be done (the helper there is too old, or that user has never saved a PS5 game on that console), it says so and what to do. A game turned on before that waits, and asks which save to keep once the game saves there by itself.
- **The PS5's own page shows save sync.** Saves on the console page lists the games kept in step for that user, where each one stands (in step, waiting for the other PS5, choose which to keep, or can't sync) and when the app last updated it. Changes are still made in the app.

## 12.6.46

**Installs**
- **Deleting a package right after installing it from the console gives its space back (#979).** The installer kept the package open for 10 minutes after the install (longer if the PS5 skipped part of it), so the space stayed used after the delete. It now opens the package only while the PS5 is reading it.

**Clean up**
- **Space no file uses (#979).** For an M.2 or USB drive, **Check** compares the space the drive counts as used with what its files take, and says how much no file holds. It reads names and sizes only.

**Save sync**
- **Save sync no longer stops working until a restart** when you pressed Send while its once-a-minute check was running.

## 12.6.45

**PS5Upload Minion**
- **Save backup times show the PS5's own time (#978).** On some consoles the page still showed backup times in UTC (3 hours ahead in Recife). Minion now reads the time zone the way the PS5's own clock does, and falls back to the old way when it can't. If times still look wrong, **Settings › Time zone** lets you pick your UTC offset by hand. Needs the new helper.

**Play Together**
- **When a friend's controller does nothing on "Who's using this controller?"** (reported on an early-firmware PS5), the helper log now says whether the PS5 took or refused that controller's input, so a bug report from the host shows where it stops. The friend's guide says to ask the host for one.

**Installs**
- The message for a 0x80B2 install error is in plain words now, in every language.

## 12.6.44

**TV mode (#976)**
- **A Remote Play-first screen for TVs.** On Android TV and Google TV the app opens in TV mode: your console as one large card with **Play** (it wakes the console if it's resting) or **Resume**, the essential picture, sound and controller settings, and remote access through Tailscale. Everything works with a TV remote or controller, with large buttons and a clear highlight, and Back goes where you expect. Transfers, installs, files and tools are one press away under **Full app**. Settings › App › General turns TV mode on for any device.

**Files**
- **Folder sizes, without scanning in the background (#974).** A folder shows its size when it's already known (for example "48.2 GiB · 2 days ago"), from "What takes space?", clean-up scans or an earlier measure. **Measure size** (a folder's menu) and **Measure everything here** measure on request, one folder at a time, pausing while anything else runs on that console; a packed game shows the space it really takes. A size is forgotten when PS5Upload changes something inside the folder. "Keep folder sizes fresh" (off by default) re-measures folders you open, at most once a day.
- Going back in the second pane of the two-pane view highlights the folder you came from, as the PS5 side already did.

**Games**
- **"Something wrong?" on the game page** checks the usual reasons a game won't show or start, in order: kstuff for fake packages, the mount layer, the package size limit, missing from the home screen, file permissions and free space. Each says OK, problem or can't tell, with what to do.
- **Fake packages on firmware 11.61 to 13.60:** the install screen says they need the latest kstuff (fake-package support up to 13.60), and a launch that fails (CE-100022-5) says the same.
- Game folders made by Convert on the PS5 can be read and started by the console.

**Save backups**
- Network-share backups run every 10 minutes, 30 minutes, 1 hour, 6 hours or once a day (and after a game closes, as before).
- The PS5's internal storage can hold an extra copy too; a console reset wipes it, so the computer or network copy stays the safe one.

**Bug reports**
- The GitHub report no longer claims a zip is attached: the app shows where it saved the zip, with **Show in folder**, and the issue form has a box to drag it into.

**Help**
- The FAQ covers installing from a laptop over a direct Ethernet cable.

**Fixes from a full review**
- **Uninstall with "delete the files" re-checks the whole folder right before deleting**, and refuses a folder that holds another game, another game's disk image, or a game whose name differs only in letter case.
- **Restore:** only one restore can start or finish on a console at a time; a game that can't be checked no longer fails the whole list; when the PS5's uninstall isn't available it says so.
- **Play Together:** a friend pressing PS no longer resets the guard that keeps a plain ✕ from picking your user; saved switches can't be lost or corrupted when two change at once, and one bad entry no longer resets the rest; a friend mashing buttons can't flood the log.
- **Folder sizes:** a size measured while something was being written isn't kept; installs, uninstall, clean-up and restore now forget the sizes they change; the same console over Wi-Fi and Tailscale shares its sizes; folders above PS5Upload's own data can be measured.
- **Something wrong?:** a game on PS5Upload's own disk-image mount no longer asks for ShadowMount+, and the check never waits more than 30 seconds on a console that doesn't answer.
- **Convert on the PS5** checks a package's size against that console's own firmware.
- **Archives:** a crafted RAR archive can no longer make the PS5's unpacker hang or grow in memory, Stop works while it checks a password, and passwords and keys are wiped after use. The console page's "Choose items" asks for an archive's password first.
- **Network shares on the console page:** one failed read no longer loses a game's title for good, lost covers come back, and very long image files read fast.
- **Cheats:** a cheat line of exactly 255 characters applies.
- **Workshop:** content ids are written only into fake-signed programs; a typed-in source starts without the last game's options.
- **TV mode:** a "TV home" button on Play and its setup, and Esc in a text field leaves the field, not the screen.
- Smaller fixes: Sound on works in one press at volume 0; the guest page's hint goes away; a refused account ID write no longer shows "Saved"; network-share save backups keep other consoles' users; a folder called "constructor" shows no bogus size.

## 12.6.43

**Install from archives**
- **Choose what to install or unpack from an archive (#969).** When a .zip, .7z, .rar or tar holds several packages or folders (a game, its update and add-ons), "Choose files…" lists what's inside with checkboxes; only what you tick is installed, uploaded or unpacked. Packages inside a .zip show their game, version and type first. Extract on the PS5 (in the app and on the console's own page) can leave out top-level items the same way.

**Fake packages (Workshop)**
- **The Workshop won't build a package the PS5 can't open.** The PS5 limits how large a fake package it will open: on firmware 13.x the package plus the add-on space the game reserves must stay under 450 GiB (256 GiB on 7 to 10, and so on). Before any work, the check shows how much room is left, and a package that wouldn't fit is refused with the reason and a "Make a game image instead" button.
- **Leave out the AMPR emulator from a game that isn't in asset packs.** Offered when the check says it's safe (the library in the game is the emulator, and nothing points at packs), off by default; otherwise it says why the emulator stays.
- While a game is being checked, the options line says so, instead of "Check a game first".
- A game's emulator log (`playgo.log` and similar at the game's top level) no longer makes the AMPR index look out of date.

**Restore to home screen (#961)**
- **A restore that fails no longer blocks the rest.** The PS5's unfinished copy is removed (which also clears it from the PS5's downloads), the package goes back where it was, and Restore all carries on with the next game. It stops only when the PS5's installer stops answering, and says to restart the PS5.
- The room check now counts what the PS5's internal storage really uses (about 1.2 times the package plus 1 GiB), the likely cause of restores failing near the end of a long batch; each restore logs room, Sony's code and how it ended.
- A restore no longer stays "queued" or "being restored" after its run ended or the engine stopped answering.
- **A screen that hits an error shows "Try again" instead of a blank window**, and the rest of the app keeps working.

**Remote Play**
- **Pairing setup (#971):** the offline sign-in step only ticks once the account really is signed in, "Allow" writes the same user that pairing uses and checks it took, and a changed account ID is read back; if a restart drops it, the setup offers to put it back.
- **The stream's stats show "PS5 sent N fps" and "N skipped here" (#972)**, so a stuttering picture shows whether the PS5 or this computer is behind.

**Cheats**
- **Large cheat tables apply.** A patch longer than about 85 bytes failed with "Patch bytes exceed helper limit"; long patches are now split safely, and the limits match the helper's (64 cheats, 4096 locations each). Errors name the cheat and the limit.

**Uninstall**
- A failed uninstall says what the PS5 refused, instead of an install error.

## 12.6.42

**Docker and the self-hosted web UI**
- **Go live works from a phone or another computer.** Opening the web UI from a device the engine lets in (`PS5UPLOAD_ALLOW_IP`), Go live said "Can't reach the engine": Docker Desktop makes every visitor look like the computer itself, so the engine refused them. It now lets in the devices the setting lists, as it does for everything else, and stream keys still never leave the engine. Play Together's host controls had the same problem and work now too.
- **Go live can run in the Docker image**, on ARM (Apple Silicon, ARM NAS boxes) and x86 alike: the image now carries what the downloaded ffmpeg needs to start, including the certificates for secure stream sites.
- When Go live is refused, the panel says why instead of "Can't reach the engine".

## 12.6.41

**Play Together**
- **Your Play Together switches are kept for next time.** Block PS & Create, "A friend can play as me on Player 1", the number of players and the other host switches are saved, also across restarts, instead of going back to their defaults.
- **Turning the phone sideways goes full screen in a browser**, on the friend's page and the controller page, as it already did in the app. On an Android phone the browser's bars go away; on an iPhone the page folds Safari's bars away as far as iOS allows (for the whole screen there, add the page to the Home Screen).
- Each PS press a friend makes after picking a user is noted in the log, saying whether it went to the PS5, so "PS does nothing" can be traced.

**Web pages**
- **Added to a phone's Home Screen, every PS5Upload page shows the PS5Upload logo and the name "PS5Upload"**: the web UI (Docker or self-hosted), a friend's Play Together page, the controller page and the console's own page, in Safari, Chrome and other phone browsers. Remove an icon you added before and add it again to get the new one.

## 12.6.40

**Play Together**
- **Full screen on an iPhone or iPad.** iOS browsers can't put a web page in full screen, so the guest page and the controller page hid their Full screen button there. It's back: it fills the page with the game, and the first time it explains how to get the whole screen (add the page to your Home Screen and open it from there; it rejoins the same game).

## 12.6.39

**Play Together**
- **A friend joining can no longer end your game by taking your PS5 user.** When a friend's controller connected, the PS5 asked who was using it with your user picked, and pressing ✕ moved your user to them, which ended your Remote Play. A friend's plain ✕ is now held back until they move off your user, and their page says not to pick it. If the PS5 still ends your stream that way, the app starts it again by itself.

**Remote Play**
- **Show or hide the on-screen controller from the stream.** A button on the stream's bar on a computer, and in the stream menu on a phone or tablet (also in full screen). It was only in Settings before.

**Games**
- **Uninstall can also delete the game's files.** For a game played from a folder or a disk image, Uninstall asks whether to keep them or delete them too (it shows the size), and deletes only after the uninstall worked; an image is unmounted first. An installed fake package, or a game whose files are already gone, uninstalls as before.
- **The console's page shows the real title and cover of disk images on a network share (#963)**, and lists several copies of one game as one. Compressed `.ffpfsc` images show their title id with "Title not read".

**Fake packages**
- **The Workshop says what it builds:** a fake PS5 package with a plaintext game image, the kind the latest kstuff (fake-package support up to 13.60) and Kraken Mount both take, with the two ways to play it side by side. a53_ppr is only mentioned for firmware up to 11.40, and a game installed with an older kstuff may need installing again.
- **Converting a game in zstd packs to `.pkg` no longer warns that its ampr_emu.index is stale** when the only differences are the files the conversion itself rewrites.

**Starting games**
- **A game the PS5 refuses to start no longer restarts the PS5's menu.** After the console refused a launch outright (for example 0x80020016), the helper tried a second way in through the menu, which restarted it and could stop ShadowMount+. It now stops and says what the refusal means.
- **Packages built in the Workshop write their content id into their fake-signed programs**, as the current signing tool does; they were zeros before.

**Payloads**
- **kstuff that stays in the kernel is explained.** Newer kstuff builds don't keep a running program, so they never show as running and can't be stopped. When the PS5 reports kernel access but no kstuff program runs, the Payloads page and Send payload say kstuff is probably active, how to check, and that changing it needs a restart.
- **Your saved Payload Manager payloads stay listed on On your PS5.** A failed second request could hide the list while the count still included it.

## 12.6.38

**Games**
- **Games that vanished from the home screen after Rebuild Database can be put back (#961).** A fake package game still on its drive but no longer on the PS5's home screen now shows **Not on the PS5's home screen** on its page, with **Restore to home screen**; **Restore all** in Games does every such game. The PS5's own installer takes the package back from the drive, so nothing is downloaded. Your database is backed up first, and if the PS5 won't take a game, its files are put back where they were. It needs room for one more copy of the game while it runs.
- **Pressing Play on such a game no longer unsettles the console.** It used to try harder and harder ways to start a game the PS5 no longer knows, which could restart the PS5's menu. It now stops within seconds and points you to Restore.

**Extract on the console**
- **Password-protected RAR archives can be extracted on the PS5 (#958).** In Files on the console page and in the app's file screen, Extract now asks for the password of a `.rar` the way it does for `.zip` and `.7z`. This covers new and old RAR archives, multi-part sets (pick part 1), and archives whose file list is hidden behind the password. A wrong password is said plainly and leaves no files behind.

## 12.6.37

**Activity**
- **An upload still going after you closed the page shows as running when you come back (#954).** The upload itself always carried on, but Activity listed it as "Interrupted" next to a second, running copy. It now picks up the same entry.

## 12.6.36

**Play Together over the internet**
- **Friends joining from Firefox, a VPN or IPv6 are no longer turned away.** Their browser sends more connection details than the hub allowed per minute, so the hub closed the join and the page said it couldn't reach the hub. The hub now allows a realistic amount for every browser and for several devices behind one home connection, and the join page sends only the details the app can use.
- The hub answers its address with a trailing slash too, tells search crawlers to stay away, and counts which limit stopped a connection, so problems like this show up straight away.

## 12.6.35

**Files on a phone**
- **Name and path fields get the full width (#936).** New folder, New file, Rename, Download from a link and Go to path no longer squeeze the text box: on a phone the field takes the width of the card and its buttons sit on their own line, so you can see what you type and the buttons never break mid-word. Tablets and computers look as before.

**Convert**
- **A running build is found again even if the page closed within seconds of starting it (#954).** The link to the build is saved at once instead of with the next progress update.

## 12.6.34

**Payloads**
- **Your own payload sources are back.** In Payloads, add a GitHub, Gitea or Forgejo project that publishes payload files, and pick the file once (for example `kstuff.elf`). Its card shows the release you have, says when a newer one is out, and has Download, Update and Send to PS5. Nothing happens on its own: it checks only when you open Payloads or press Check, downloads only when you press Download, and before sending shows the file, its release, size and checksum. Only add projects you trust. The built-in list stays a guide with links.

**Files**
- **Two panes on a wide screen (#952).** Turn on Two panes to keep the PS5 on one side and this computer, a saved server or another console on the other, and copy or move between them. Phones and tablets stay as they were.
- **Copy or move from the PS5 to a saved server (#953),** in Move to… and on the console's own page. A move deletes the original only after the copy is checked, and keeps a folder that holds links, which a share can't hold.

**Convert**
- **Closing the page no longer marks a running build "Interrupted" (#954).** The build keeps going; the reopened page picks it up or shows it finished. The queue's next game, and the install after Convert & install, wait until the page is open again, and the page says so.

**Games**
- **Check the copy no longer shows 100% while it still reads the package (#951).** It counts both reads and says which part it is on, and Cancel works in both.

**Upload & Install**
- **"The file at this link changed" only when it really did.** Servers whose copies disagree on dates or tags no longer trip it; a different size or different first bytes still do.

**Under the hood**
- The tests no longer leave folders behind in the system's temp folder (a full run used to leave about 2 GB), and CI checks it. A signing script no longer leaves its key file behind.

## 12.6.33

**Fake PS5 packages**
- **Two ways to play them, explained side by side.** Install the package (on firmware 11.61 to 13.60 with the latest kstuff, which supports fake packages up to 13.60), or mount it with Kraken Mount. Upload & Install, Convert, the hint after a game doesn't start, the Payloads catalog, the FAQ and the website now all say this the same way, and the note is information rather than a warning.

**Files on a phone (#936)**
- **The header stays put** when the list is pulled past its ends.
- **Copy and Move use a bar at the bottom.** Staged items show there with Paste here and Cancel, and a short message says when they are copied or moved. Pasted items leave the clipboard. Back still goes up folders while something is staged, and lets go of it at the top of the drive.

**Upload & Install**
- **The console page's queue no longer says "Stopped part-way" while an upload is still running (#945).** After a reload it checks again before giving up, and picks up uploads that are still going or that finished meanwhile. The same fix stops a second upload starting beside a running one in Files.

**Cheats**
- **PS4 cheats find the game's code (#946).** A PS4 game now always gets a place to look, and nothing is written unless every location holds the cheat's original bytes. If it still fails, the message names the address and what it found.
- Downloading another cheat file for a game no longer switches on cheats you never chose. Some cheat files lost lines when read; they don't any more.

**Convert**
- **"Put the AMPR emulator on this PS5"** (Settings › This PS5): the console's own Convert page can then keep an AMPR emulator when it unpacks asset packs, as the app does. Nothing is downloaded unless you press it.
- A PFS image whose last block is short now reads. A game's AMPR index that won't read says why. Files a dumping tool leaves at a game's top level stay out of packages. The newest zstd AMPR emulators are recognised by name.

**Saves**
- Opening or closing a save in Save Data while a copy, sync or backup runs is refused, instead of putting the job's files into your save.
- A save copy reports a failure when the save was closed under it, and puts the target's save back.
- Unsaved edits kept aside after a crash no longer overwrite each other.
- A game started during a long backup run is left alone until it closes.

**Remote Play**
- Typing "moved" in a console text field no longer ends the stream.
- Stop works at once while a stream is starting, and a stopped stream no longer blocks other devices.

**Games**
- A game whose folder was left behind after an uninstall no longer shows as Installed.
- Titles no longer show in the wrong language variant, and very long names no longer hide games from the installed list.
- Covers show for titles on the M.2 drive.

**Phones and the app**
- **iPhone and iPad (#950):** when the engine inside the app isn't answering, the app says why and has Try again.
- On a Mac, a crash during a transfer no longer keeps the Mac awake until restart. The engine restarts by itself after a crash again, and a restart during start-up no longer leaves no engine.

**The console's own page**
- Fixes on phones (the page no longer runs off the side), USB game scans, Files dialogs, Convert, Search, New file, user switching during a save task, device prompts, cheat downloads and covers on the M.2 drive. Refusals and counts are in plain words, game names show instead of IDs, and the sidebar fits the PS5's own browser.

**Under the hood**
- The transfer library AVA1 1.0.13 is in use everywhere.
- The API documentation and the AI-agent tools cover the newest features; translations of the newest texts were reviewed in all 21 languages.

## 12.6.32

**Storage**
- **Files shows the right free space (#944).** Files kept its own copy of the drives, and Refresh didn't read it again, so a chip could show 98 GiB when the drive had 163 GiB. Every screen that shows drives now reads the same list: on Refresh, when a screen comes back, and when a job on that console ends.
- **The numbers say what they are.** Free space is in GiB everywhere, only space you can copy into is counted, and the Volumes and Hardware screens say that the PS5 holds space back for itself, so its own Storage screen can show less.

**Collection**
- **A package that is cut short or still being copied is no longer treated as whole.** Organize leaves it alone and Check says it is cut short.
- Check reads every part of a split package.
- Organize never files anything inside a folder that is itself a game.
- When the undo log can't be saved after a move, Organize says what moved and that Undo may be incomplete.

**Save Data**
- A save is never written while its game is running, and a console that can't say what is running is treated as busy, not idle.
- A restore is only accepted into the PS5's own save folders and the emulator save places the app supports.

**Upload & Install**
- **A package can't be renamed while an install of it is unfinished**, however long ago the PS5 last read it. The message says how to free it.
- "Name on the PS5" shows how many bytes are left before it sends.
- Covers show for game folders whose `SCE_SYS` folder is in capitals.
- A stopped job in the queue shows as stopped, not failed, and no longer holds the queue.

**Updates**
- **Opening the app while an update is installing no longer says the update failed.** It shows "Finishing the update…" and starts the new version.

**Play Together and phones**
- A link that was replaced or has lapsed no longer reaches the host's "wants to play" prompt, and an invite after a lapsed one gets its internet link again.
- A phone allowed to watch can't come back as a controller. A kicked phone can't get back in (the link's key changes; other phones carry on).
- A guest's PS button stays blocked through a lost connection, and a kicked guest's input can't reach the next guest.
- One guest can no longer cut the host off the internet hub, and idle guests can't hold seats.
- Phone input is paced so a flood can't swamp the host; normal play is untouched.

**Mesh Drive**
- With three or more consoles, links no longer undo each other's changes.
- A folder whose first entries were hidden files could be sent to the trash with files still in it; the whole folder is now read first.
- A newer file here is never overwritten by an older copy during failover; both are kept.
- A folder whose console is gone can be left.

**Sharing and transfers**
- Long file lists are no longer dropped, received settings are checked, and a retail game is refused whatever it is sent as.
- A finished folder download no longer fails on retry. "Download to a saved server" can't write outside the chosen folder.
- Transfers between devices: a use-after-free in the PS5 helper's receiver, a job being ended by another device, an upload that couldn't resume after a disk error, and memory a peer could make grow are fixed.

**Look and wording**
- On a phone, Upload & Install's buttons are one row, sideways Files shows more rows, payload rows are compact, and the Files menu's look-alike items are renamed and grouped.
- Arabic and Persian keep names like "ShadowMount+", paths and versions in their order.

**Fixes found in audits**
- FTP folder checks can't be fooled by servers that treat names as patterns.
- Crafted disk images and archives are refused instead of grinding or filling memory.
- Guest IPs and names are no longer written to the log.

## 12.6.31

**Upload & Install**
- **Change a fake package's name before installing it (#937).** Pick one package and edit "Name on the PS5". The name is changed inside the package, in place, without rebuilding it, and checked afterwards. Packages signed by Sony, split packages and packages on a server are refused.
- **Stream & install no longer sits at 0% in silence (#942).** Before it starts, the app checks that the PS5 can reach this computer. If it can't, or the PS5 never fetches any of the package, the install stops with the likely cause (most often this computer's firewall) and offers Retry via upload.

**Convert**
- **Free an archive's space while it unpacks (dangerous, off by default).** For a drive with no room for the archive and the unpacked game together. A .zip is freed file by file, a .7z block by block, and a multi-part .rar part by part; other archives are deleted once unpacked and checked. The archive is deleted for good: if anything fails on the way, you keep only what was unpacked so far. It asks every time, and it is for one game only.
- **".pkg" now says what it is:** a fake package (FPKG).
- **The PS5's own Convert page has the unpack options too.** For a .pkg of a packed game: unpack the asset packs, and leave out the AMPR emulator. Keeping the emulator is offered only where it is known to work with plain files.
- **The unpack options are easy to find.** For a package, Options starts with "Asset packs and AMPR", which says what to do before a game is checked and when a game has no packs. The queue's per-game choices have them too.
- **A package follows the game's own languages (#939).** When the game's own PlayGo data names its languages, the package declares those, not all 31. "Every language" and a single language can still be chosen.
- **No more false "ampr_emu.index is stale" warning** when the output gets a fresh index anyway.

**The PS5 helper**
- **The app says when the helper on the PS5 is out of date (#941).** A notice on Home, a toast and the bell, with an Update helper button. It never sends by itself, and waits while a transfer, an install or a game start is running.

**Games**
- **A damaged package says so in plain words.** The copy check now reads, for example, "This file's data is damaged: 56,116 of 1,529,208 blocks don't match (3.7%, about 3.43 GB)", with what to do. The technical lines are under Details.

**Payloads**
- A search box appears once the saved list is long, and each section shows how many it lists.
- **Fake PS5 games on firmware 11.61 to 13.60 need kstuff 1.15 or newer.** The notes now name the version instead of a date, and say the catalog's copy may be older.

**Accounts**
- **Renaming a user works again (#940).** The console refused every rename with error 0x800D0208, because the name was sent with the wrong size. Names are limited to 16 bytes, and a refusal now says why instead of blaming missing privileges.

**Files and the phone layout (#936)**
- **Selecting no longer moves the rows.** On a phone the tick box appears at the end of the row, where ⋮ was.
- **One short top bar.** On Android phones the back and forward arrows are gone (the system Back does that) and the bar is shorter; in Files the bell moves into the Files bar. iPhones keep the arrows.
- **The bottom More menu has every action** the row's ⋮ has when one item is selected.

**Save Data**
- **Backup times on the console's own page are right (#928).** They showed three hours off for some time zones.
- **Restoring a "before restore" backup can no longer delete that same backup.**
- Copying an emulator save to a console that has no folder for it yet now works.

**Fixes found in an audit**
- A finished Convert output that could not be renamed at the end is no longer deleted when you start the same build again.
- A folder upload from an SFTP or FTP server sends linked files whole, not their first few bytes.
- Two downloads of the same file into one folder can no longer delete the finished copy.
- Damaged or crafted packages and images are refused instead of crashing the engine or filling the disk. Extracting from an .ffpkg refuses a path with ".." in it.
- A game folder whose ID belongs to a system app can no longer be registered over that app.
- The shell's recursive chmod no longer follows links out of the folder.
- A cancelled Remote Play PIN stops working on the console right away.
- An image mounted at a long or oddly written path can be listed and unmounted again.
- Notifications saved on the console read back correctly after a restart.

**Look and wording**
- Clipped labels fixed on phones and in long languages (bottom tabs, Files selection bar, Workshop choices, "1 copy" on game cards, the sidebar in German).
- Arabic and Persian: paths, names and sizes keep their order.
- A partial backup restore shows as a warning, not a success. Small close buttons are easier to hit.
- Counts read right for one item ("Checks passed: 1").
- Translations of the newest texts were reviewed in all 21 languages.

**Website**
- New screenshots from a made-up console with invented games, and the pages, README and FAQ cover the last ten releases.

## 12.6.30

**Files on phones**
- **Back closes what's open first (#932).** On Android, Back used to leave Files even with a menu open. Now it closes the open menu or dialog, then leaves selection, then goes up one folder, and only leaves Files at the top of a drive.
- **More room for your files (#936).** On a phone, the top of Files is now one compact bar that stays put while you scroll: the folder name, Search, the drive switcher and ⋮ for the rest, with the path below it (beside it when the phone is sideways).
- **Long-press to select.** Checkboxes stay hidden until you long-press a row (or pick ⋮ → Select). While selecting, the top bar shows the count and Select all, and a bar at the bottom offers Copy, Move, Rename, Delete and More. Tablets and computers look the same as before.

**Play Together on a TV (#926)**
- **The join screen works with a TV remote.** The arrows move between buttons, OK presses one, and the first useful button already has focus. Back steps out in order: it closes a dialog, then shows the buttons, then leaves full screen. During the game the remote's arrows and OK play the game.
- **On Android TV**, the app's first screen offers a big "Join Play Together" button, the game opens in full screen, and the focus ring is easy to see from the couch.

**Convert**
- **A packed game can become a plain package (#933).** When you make a .pkg from a game whose files are in asset packs (zstd or LZ4), Convert now writes the files out plain again, on by default. A second option leaves out the AMPR emulator files. That one is off by default, because it isn't known yet whether every game runs without them.

**Games**
- **Updated PS4 games show their real version (#934).** PS4 games with an update installed showed no version and were offered the update again. The app now reads the version where PS4 games keep it, so the game page, update installs and cheat matching see 01.32 instead of 01.00.

**Backups and cheats**
- **A restore that put nothing back no longer says it worked.** If only some files came back, the Backup screen says how many couldn't be restored.
- **XML game patches check they're writing into the game itself**, as other game patches already do.
- **The console page stays usable during big transfers.** One worker is always kept free for the page.

**Safety fixes from an audit**
- The app only installs an update file that matches the checksum of the release it checked, and checks it again right before installing.
- The app's pages can only read the files they show (screenshot previews and game covers), not any file on disk.
- Sending a payload by its path only sends payload files.
- Adding the app to an AI agent only passes a clean web address, and a failed move keeps the agent's old entry.
- NAS and FTP file names that aren't standard text now list and copy instead of failing.
- A save restore can never write outside the save folder it names.
- Replies from consoles and servers have size limits, so a bad reply can't fill memory.
- Extracting from an .ffpkg image refuses a folder that contains itself instead of running forever.
- Release builds check the tools they download and pin their base images.

## 12.6.29

**Fake packages (FPKG)**
- **The "won't start" warning for fake PS5 games is gone.** Fake PS5 games now play up to firmware 13.60, the newest a public jailbreak reaches, so the warning could no longer appear anywhere. The fake-package note keeps its payload list, and a failed launch on 11.61 to 13.60 still says a fake package needs the November 2026 kstuff. Convert marks the package as the usual choice once a game is checked.

**Files**
- **Long names stay readable on a phone held sideways (#931).** In landscape, rows showed every action button and cut the name to nothing. A sideways phone now gets the same rows as upright: the name wraps, its type and size sit below, and the actions are behind ⋮. Computers keep one line per row.

**Saves**
- **Using a received save keeps the file.** "Use this save" on a save someone sent you deleted the received file, even when the save was refused. It now reads the file where it is.
- **A failed backup zip no longer deletes the file you chose to replace.** The new zip is written in full first, then put over the old one.
- **Backup clean-up only touches its own temporary folders.**
- **A console removed while the backup list was being sent is no longer backed up.**
- **Restoring a backup on the PS5 only reads files inside that backup.**

**Cheats and the PS5 helper**
- **Cheats never write into a system module mistaken for the game.** In some PS4 games another module sits where the game's own was expected; game patches no longer write there.
- **A game patch that can't be recorded is not left in the game**, so turning it off always takes it out. An over-long cheat value is refused instead of written cut short.
- **SDK Changer** no longer patches past the end of a short file, and stops 32 folders deep instead of running out of memory on a very deep game folder.

**Fixes found in an audit**
- Remote Play keys with a stray character are refused instead of crashing the engine.
- WebDAV servers that answer with the wrong part of a file are caught, so a copy or install never gets wrong bytes.
- A game whose content ID looks like a path can no longer place the built package outside the folder you chose.
- A Play Together friend's player opens no new video decoder after it stopped (phones have only a few).
- A bug report for a console that hasn't been checked yet no longer shows another console's details.
- After sending the helper, every console's own status updates right away, not after the next check.
- Release tooling never marks an older version as the latest.

## 12.6.28

**Fake packages (FPKG)**
- **Fake PS5 games play up to firmware 13.60.** A kstuff build with fake-package support up to 13.60 came out in November 2026. The app no longer warns that an installed fake PS5 game won't start on 11.61, 12.xx or 13.xx: the warning now appears only above 13.60. The fake-package note, Convert, the Payloads list, the FAQ and the README say that firmware above 11.60 needs that November 2026 kstuff (or newer). Convert again suggests a package, not an image, for a PS5 game on 13.60.
- **A fake PS5 game that won't start says why.** On 11.61 to 13.60, a launch that fails now adds that a game from a fake package needs the November 2026 kstuff, so load it and press Play again.

**Play Together**
- **A friend sees the whole picture (#929).** On some Windows PCs a friend's picture was zoomed into its top-left corner, and on a wide window the bottom could fall below the screen. The friend's player now shows the whole picture, fitted to the window.

**Saves**
- **Backup times show in your own time zone (#928).** Save backup times were shown in UTC. They now show in the device's local time, in the app's language. Backup names don't change.
- **EglantinePS5 Switch saves are backed up (#927, thanks EnriqueWood).** Automatic backups, Back up now and Restore now include EglantinePS5's Switch and Switch 2 saves, listed in their own group. Restore waits until EglantinePS5 is closed, and its saves never mix with ProsperoEden's, in backups or when two consoles sync.

## 12.6.27

**Install**
- **PS4 add-ons install even when their title ID differs from the game's (#924).** Some games use a different title ID for their add-ons than for the game itself (Dead or Alive 5 Last Round: game CUSA01778, add-ons CUSA01601). The app refused those add-ons with "the base game is not on this PS5", even though the PS5 installs them fine. Add-ons are no longer checked for a base game; the PS5 decides. Updates still are, because the PS5 accepts an update without its game and then installs nothing.

**Files**
- **Long names are readable on a phone (#923).** On a narrow screen a long file or folder name now wraps onto up to three lines, with its type and size underneath, instead of being cut off after a few characters. Wider windows keep one line per row.

**Play**
- **"Server shutting down" is explained.** When the PS5 ends the stream because something else took over (a controller at the console was used, another device started Remote Play, or the PS5 was turned off), the app now says that in plain words and tells you to press Start to play here again.

**Your servers**
- **Editing a server while it signs in uses the new settings.** If you changed or removed a server connection while the app was signing in to it, that sign-in could be kept with the old settings. It is now dropped, and the next use signs in with what you saved.

## 12.6.26

**Cheats**
- **PS4 games' cheats can be switched on (#920).** In a PS4 game, the app looked for the game's code in the wrong place, so every switch answered "the game's code is not loaded yet". It now uses the PS4 game's own code. As before, nothing is written unless every location holds the cheat's original bytes, so a cheat for another version of the game is still refused.

**Play**
- **A PS5 that isn't jailbroken can use Remote Play (#921).** Play › Set up now says so when the helper isn't answering and opens pairing with the PIN the PS5 shows, with a note on what to type for the account ID. Play Together, starting a game from the app and the console checks still need the helper.

## 12.6.25

**Downloads from your servers**
- **An FTP download that drops mid-file picks up where it stopped.** If the connection to the server was cut partway through a file, the copy failed with "ended early on the server" (or a stream to the PS5 failed with "short remote read") instead of carrying on. It now signs in again and continues from that byte.
- **Stopping a server-folder copy while its file list is still loading stops right away.** It used to sign in to the server again first, which held up the stop on a slow or sleeping server and could end with a sign-in error instead of "cancelled".
- Stop also takes effect between empty files, and a server that reports impossible file sizes can no longer crash the size count.

**Security**
- The SSH library used for SFTP servers is updated to the release that fixes a known timing weakness in RSA (RUSTSEC-2023-0071), and a cookie library to its fixed release.

## 12.6.24

**Play Together**
- **"Press PS, then pick Quick Play on the TV" no longer stays over a friend's game (#916).** The app only learns that a friend picked a user when it sees PS and then ✕, so a pick made any other way left that hint, and the buttons with it, on top of the picture in full screen for the whole session. It now holds the screen for 30 seconds at most, then hides like the other buttons.

**Uploads**
- **Stream & install on a package already waiting in the queue starts it.** A package added with Add to queue and then sent with Stream & install joined the waiting row but didn't start it.

**Other**
- **Thank you** to Sponge Bob, Kornakkel and two anonymous supporters, now on the Thanks & Support page.
- Two Remote Play messages no longer name another app.

## 12.6.23

**Uploads**
- **Add to queue streams packages too.** On Upload & Install, Add to queue used to copy a .pkg or .fpkg to the PS5 before installing it. It now adds it as a Stream & install, the same as the main button, but waits for Start queue. To copy a package first, use Upload & install.

**Windows**
- **A clear message when Windows blocks the engine (#914).** Smart App Control and app-control policies only run code-signed programs, and PS5Upload's Windows builds aren't signed yet, so the engine couldn't start and the app showed a generic hint. It now says Windows blocked it and what you can do: ask your administrator to allow the PS5Upload folder, turn Smart App Control off, or use the Docker version from a browser. RAR extraction blocked the same way says so too.

**Docker**
- **Folders the container can't use are named at startup.** If the data folder, the staging folder or a browse folder isn't writable (or readable) by the container's user, the log says which folder, that the container runs as user 65532, and the `chown` command that fixes it. The health check's data folder line gives the same fix.

**Payloads**
- **On your PS5 lists your payloads first.** The payloads saved in Payload Manager are now the tab's main list, "Your payloads", each with Launch, Load at boot, Stop and Delete. Payload Manager's own settings stay under Manage on its card, and the count at the top matches what is listed.
- **A removed payload no longer shows as Installed.** Some payloads leave a folder or settings file behind when removed (LZ4 Compression's /data/LZ4Compression). That alone no longer counts as installed.

**Saves**
- **Copy to another user works for games that name every save differently, like The Witcher 3.** These games never make a save slot with the same name for another user, so the copy used to stop and ask you to "save in the same slot", which could never work. The save's slots are now added to the other user and made theirs; their other saves of the game stay, and their save is backed up first. The same goes for Copy to another console, and for a user with no save of the game yet.

## 12.6.22

**Uploads**
- **The check on the PS5 after an upload shows its progress (#873).** Before a big file counts as done, the PS5 reads it back from its drive to check it. When the drive can't keep up while the file is still arriving, part of that check is left for after the last byte, which on a 70–160 GB game can take several minutes, and the row said the PS5 had reported no progress. It now shows "Checking on the PS5: X of Y" with the time left, and the no-progress warning stays off while the check moves.
- **A stopped upload that you resume isn't checked twice (#873).** The part the PS5 had already checked before the Stop isn't read again, as long as the helper wasn't restarted in between and the file hasn't changed since. Tried on a PS5: a 20 GB upload stopped at 10 GB and resumed checked only the new 10 GB.

**Other**
- **Clear all in the notification bell (#911).** Thanks @Dang3rZone.
- **Security:** updated the `url` library for a newly published advisory (RUSTSEC-2026-0592).

## 12.6.21

**Workshop**
- **Clearer AMPR choices in Convert (#828).** The asset pack choice and the emulator now sit together under Asset packs, and only combinations that start are offered. A game that doesn't use AMPR shows no emulator options. zstd packs always get the emulator that reads zstd, and LZ4 packs always get ampr_emu 0.4.2.1, so a game can no longer end up with an emulator that can't read its packs (which made some converted games close at start). The engine corrects that mix too, including for "Add the AMPR emulator" on a game already in packs. "Rebuild AMPR index" is hidden for games in LZ4 packs, where it doesn't apply.

## 12.6.20

**Fixes**
- **With the app using an engine on another computer, a PS5 added by its Tailscale address shows up (#907).** It was saved on the engine but never reached the app's list, so its card never appeared. The app now adds it straight away. The same goes for Add in Settings › Tailscale and in "Found on your Tailscale network". With a remote engine, the home network scan in Add a PS5 also runs on the engine's computer, so it no longer lists a PS5 as answering that the engine can't reach. Thanks to the reporter for the diagnosis.

## 12.6.19

**New**
- **Backup progress, and continue after an interruption (#895).** Both backup cards have a Backup progress button: saves and size done, speed, time left, and each game and user's state on the network share, the PS5 drive and this computer, with Retry for failed ones and Cancel. The backup's state is kept by the app's engine, so after a crash, a disconnect or a closed app the card says where it stopped, with Continue backup to do only what is left. Earlier runs are listed too.
- **Back up folders on the PS5 too (#899).** "Also back up these folders on the PS5" on both backup cards: pick a folder where an app keeps its saves (a port or an emulator, for example under /data), and it's zipped with every backup, with the same number of versions, kept per PS5, and can be restored to the same place (what is there is kept first). Trophies and play time are not included: they belong to your account and the console's database, and restoring them can break them.
- **Extract here (#891).** The Extract dialog can unpack straight into the current folder. If something with the same name is already there, it asks once: Keep both, Skip existing or Replace.
- **Playlist steps from the PS5 or a network share (#900).** "Add from the PS5…" and "Add from a network share…" add payloads stored on the console or on a saved share, so automatic playlists don't need a copy of each payload on the device you connect from.
- **Picture from a capture device in Play (#893).** On the desktop app, Settings › Picture can take the picture (and, if you like, the sound) from an HDMI capture device while Remote Play keeps handling the controller, keyboard and mouse at a low setting.
- **Android TV and Google TV (#897).** The Android app installs and shows on a TV's home screen, and can be used with the remote's arrows, OK and Back.
- **Your own Tailscale server.** SELF_HOSTING.md now explains how to use your own control and relay server with the app's Tailscale support (#901).

**Fixes**
- **Network share backups no longer fall behind the PS5-drive copy (#896).** A copy to the share was tried only once, so a single dropped connection while a big save was written failed that save for the whole run. Copies are now retried, saves the share missed are tried again later, and the card shows what reached each place and why anything failed.
- **Workshop: queued games keep their zstd setting (#905).** Games added to the queue while another was being built, or whose image format was changed in "Settings for this game", lost their asset packs. The queue's settings now show and let you change the packs, and each row shows a tag like "zstd 19".
- **Converting to a package keeps the game's own languages.** A package made from a dump listed every language with Japanese first, so some games came up in Japanese. It now uses the languages the game itself declares.
- **Clean up never offers Kraken Mount's games (#894).** Package files Kraken Mount mounts, or that sit in the folders it scans, are kept and marked "Used by Kraken Mount"; Clear finished, deleting a package after install and the space planner leave them alone too.
- **DualShock 4 touchpad press works in Remote Play.** The app's own controller readers only knew the DualSense, so pressing a DS4's touchpad (for example to open a game's menu) never reached the console.
- **Automatic playlists never load kstuff twice.** A kernel patcher that was already sent since the console started isn't sent again automatically, even when the console can't show that it is running.
- **Replacing the PS5 helper is safer (#903).** A new helper now waits until the old one has completely stopped, and a stopping helper finishes its system calls before it exits. Every start and stop step is written to a log on the PS5 that survives a crash, and bug reports include it. Automatic helper updates stay off for now.
- **The Windows app no longer slowly uses up memory** while left open: status checks that never read their reply are now closed (#904, thanks ivmreg).
- **Docker: `:latest` moves even when a release is promoted right after it's published** (#902, thanks AstroBoot-Dev).
- **Older Macs and iPhones:** the Playlists screen no longer crashes on systems older than macOS 13 / iOS 16.
- Many smaller fixes from a review of all of the above. The PS5 helper changes in this release were tried on a console before release.

## 12.6.18

**Fixes**
- **The PS5 helper is no longer replaced by itself (#903).** Two consoles crashed when the app sent a new helper over a running one by itself, and the cause isn't known yet. Automatic helper updates are switched off until it is. Sending the helper yourself works as before: press Send helper when the app says a newer one is available.

## 12.6.17

**Fixes**
- **Copying files into a running game's temporary folder works (#889).** Some games' add-on guides have you copy folders into the game's temporary folder on the internal drive while the game runs (`/app_temp0/...`). PS5Upload refused that with "console refused the transfer (9)", because that folder was not on the PS5 helper's list of places it may write to. It is now. Not yet tried on a console.

## 12.6.16

**New**
- **The window opens where you left it.** The desktop app now remembers the main window's size, position and whether it was maximized. If that screen is no longer connected, or the window would not fit, it opens centred on your main screen at a size that fits.
- **Network share backups can also keep a copy on a PS5 drive (#885).** "Backups to a network share" now has its own "Also keep a copy on a PS5 drive" option with a drive picker, and its own "Versions to keep on the PS5 drive" (for example 1 on the M.2). Each run updates both the share and the drive, from the engine, with no computer folder and no app open. If the share can't be reached, the drive still gets its copy and the share is tried again next time.
- **Save backups can be organised by user (#886).** A new "Folder layout" option for automatic and network share backups: "By user" keeps each person's backups in a folder with their name and account ID, split into Encrypted (backups that restore on this PS5) and Decrypted (files for a friend or another PS5), and into PS4 and PS5, optionally with the game's name on each game folder. "Save as a file for a friend or another PS5" then offers that user's Decrypted folder first, and you can have a decrypted copy made with each backup (these load on any PS5, and the app says so). The default is unchanged, and backups you already have stay where they are and still show and restore.

## 12.6.15

**New**
- **Run Play Together on your own server (#881).** If you host the engine yourself (for example in Docker behind a reverse proxy with HTTPS), it can now run its own Play Together hub and serve the friends' pages itself. It is off unless you turn it on, it listens on its own port, and that port serves only the hub and the friends' pages, never the engine's controls. See SELF_HOSTING.md. Nothing changes for anyone who doesn't turn it on.
- **Your own hub and friends' page address are kept (#881).** A custom hub address, STUN servers and a new "Guest page address" setting now survive an engine restart, and can be set once for a Docker container with environment variables. Settings shows whether each one is the default, your setting, or set on the server, and warns when your own pages are paired with the official hub, which only accepts its own pages.

- **Updates are quieter.** A new version shows as a small dot on Settings (the More tab on phones) and a row at the top of Settings, instead of a banner across the screen. It still downloads by itself and installs when you quit. A banner, one line only, is left for the two cases that need you: the PS5 runs a newer helper than this app, or an update didn't install.
- **The PS5 helper updates itself.** When the PS5 runs an older helper than this app, the app now sends the new one by itself, but only while nothing is running on the PS5: no transfer, install, extraction, open save, Remote Play, cheats in a running game, or another device's work. It never replaces a newer helper. You can turn this off for each PS5 in its settings. When it can't, the console card says why.

**Faster**
- **Friends join over the internet much sooner.** The friend's page connects to the hub as soon as it opens, and builds its connection while it does. With the hub far away, the time from pressing Join to being connected dropped from about 1.4 seconds to about 0.4 seconds in our tests.

**Fixes**
- **Adding a game copy to the home screen no longer breaks the installed game (#884).** Pressing Play on a dumped copy of a game that the PS5 had installed itself could make the PS5 list the real game under Console Storage, where it couldn't start. PS5Upload now refuses before changing anything when the same game is installed on any drive, and offers to start the installed game. Removing a copy from the home screen also never uninstalls a game the PS5 installed. A game page already in this state shows how to repair it.
- **Sending the helper is safer and needs you less often.**
  - The app no longer sends the helper while the PS5 is still starting up after a reboot, which could crash it. That includes when an upload recovers from a dropped connection.
  - A helper that is running, even one the app can't use, is never replaced by itself. A new helper can tell the app when the PS5 is busy, so the app waits instead of stopping that work.
  - Two devices sending the helper at the same moment now restart it once, not twice.
  - Automatic sends are limited to a few per hour per PS5, and stop with an explanation if the PS5 keeps restarting afterwards or another PS5 now answers at that address.
  - On a slow network the app waits for the helper to arrive instead of giving up after a minute, and it waits up to two minutes for the new helper to start instead of telling you to send it again.
  - The PS5's boot copy of the helper is never replaced with an older one.
  - Clearer messages for a missing local-network permission on Mac, iPhone, iPad and Android, for IPv6 addresses (use the PS5's IPv4 address), and for a PS5 that just started.
  - When the helper isn't running, the screen says why it isn't sent by itself, and the app tries again every 15 minutes instead of giving up after three tries.
- **The app says when the connection to the PS5 keeps dropping.** When the PS5 drops in and out several times in a few minutes, a note says so, with what to try. When it started around when a USB drive was plugged into a PS5 on Wi-Fi, the note says that USB 3 drives can disturb 2.4 GHz Wi-Fi, and to try a cable, 5 GHz Wi-Fi, or moving the drive away from the console. Bug reports now include the recent drops and whether the PS5 is on a cable or Wi-Fi.
- **A PS5 on a weak network no longer gets its helper replaced while it is running.** When the helper was running but slow to answer, the app could send a new one over it, which cut every connection and made the PS5 drop in and out even more.
- **Internet invites no longer lose their outside address after one lost packet.** The address lookup is now retried and refreshed while a room is open, and it no longer pauses the stream of every friend already playing.
- **A friend leaving while the host replies no longer breaks the room** for a moment and reconnects it.
- **After the hub restarts, invites work again within about 5 seconds** instead of up to 30.
- The hub passes messages through without rebuilding them, about five times less work per message.
- Thank you to everyone who supported PS5Upload this month; the Thanks page has your names.
- Most of the PS5 helper changes in this release have not been tried on a console yet.

## 12.6.14

**Fixes**
- **The PS5 helper starts again when it is sent twice at once (#877).** In 12.6.13, when a payload loader and you both started the helper within a few seconds, the second copy stepped aside, and if the first then failed to start, no helper was left running and the app said the helper isn't reachable. The second copy now waits for the first and takes over if the first doesn't come up.
- **An older helper is named as one.** When the PS5 runs an older helper (for example one a payload loader starts when the PS5 boots), the app now says an older helper is running and offers to send the new one, instead of saying the helper isn't reachable.
- **Uninstalling a game that ShadowMount+ put on the home screen (#879).** The app no longer takes apart ShadowMount+'s own mount when you uninstall such a game, and it tells you that ShadowMount+ will add the game back on its next scan while its image is still in a scan folder. The app also no longer reports an uninstall as done while the game's tile is still on the home screen, and says so when it could not check.
- The helper only takes down a game's mount when it is one it made itself, never the console's own mount of an installed game.
- Not yet tried on a console.

## 12.6.13

**Fixes**
- **A resumed upload finishes sooner (#873).** After an interrupted upload was resumed, the PS5 checked everything it had written before the interruption only after the last byte arrived, which could take minutes for a large game. It now checks those bytes while the rest of the file is still arriving. Stopping an upload also no longer waits up to 30 seconds while the PS5 works out its free space.
- **Sending the PS5 helper twice at the same moment no longer leaves the two fighting.** One starts, the other steps aside. A stuck helper no longer makes the next one wait about a minute instead of 10 seconds.
- **Deleting a user always deletes the user you picked.** Users with very large id numbers could be mixed up in the saves list or could not be deleted at all.
- **Building from a large solid RAR or 7z archive** no longer leaves the app waiting with no progress and no Stop while the archive is scanned.
- **Installing from a saved server** opens the package once instead of twice and reads it in larger pieces.
- **Folder uploads stop right away** when you press Stop, even while the app is still listing the folder.
- **Saved servers:** browsing an FTP server no longer waits for an upload on the same server to finish; long folders page faster.
- **Copying a folder from a PS5 share** that holds a file with a very long name now says so, instead of reporting done with that file missing.
- **Cheats:** searching is faster, and a search with no connection says it failed instead of showing no results.
- **Mesh Drive:** a PS5 that stops answering mid-sync is marked as away instead of failing every file after it.
- **Windows:** a build into a folder you cannot write to says so, instead of "already being built"; Tailscale works when your Windows user name has non-English letters.
- **The PS5's package installer** no longer lets a stalled connection hold a slot for hours.
- Smaller fixes: the engine log never skips a line, finished install sessions are cleaned up, the update check gives up quickly on a dead network, and a Payload Manager rename interrupted once is finished the next time.
- The PS5 helper changes have not been run on a console yet.

## 12.6.12

**New**
- **Save a link straight to a PS5 folder, without installing it (#872).** In Files, More › Download from a link saves the file into the folder that is open. On Send, a package link has a new "Save to a PS5 folder" button next to Install. The file goes to the console over your network and is not stored on this computer.
- **Links from servers that only send a file in one piece now work (#872).** Some download hosts cannot hand out parts of a file. Such a link was refused everywhere. Now it can be saved to a PS5 folder, and a package from it installs by saving to this computer first (the app picks that way and says so). If one of these downloads is interrupted it starts again from the beginning, and the app tells you that before you start.

**Fixes**
- **Extracting an archive that doesn't fit is now really refused at the start (#869).** The check added in 12.6.11 did not run on the console when the archive was extracted into a new folder, which is the usual case. It does now. The PS5 also stops an extraction when the drive runs out of room, before the drive's last reserved space is used up.
- **Uploads no longer show "Finalizing on PS5" while data is still being sent (#873).** After a Stop and Resume the app could count some bytes twice and show 100% early. When the PS5 really is quiet after the last byte, the row now says for how long, and the log records what the PS5 was doing. The long wait in the report is not explained yet; these details are there to find it.
- **Screens keep what you were doing when you look at another console and come back.** Screenshots and Videos selections, Play set-up steps, the game page's lists and open dialogs, running Workshop tools, the Payloads cards, the shell session, the kernel log and search results were all reset.
- **Files:** two drops in a row no longer run as two mixed-up operations; Send to another console waits until it knows what is already there; an upload queue resumed after a dropped connection carries on with the rest by itself.
- **Queue and installs:** Retry on one failed install no longer starts the whole queue; Stop is no longer lost while archive parts download; Clear finished no longer deletes a package that is queued to install again; an install the PS5 never confirmed is no longer shown as "installed and verified".
- **Saves:** two save operations on one console now wait for each other (they could close each other's save half done); the backup server choice no longer snaps back; Save to USB no longer fails because you looked at another console.
- **Remote Play:** two crashes on damaged network packets; a black picture for the whole session on systems without the fast video decoder; screenshots that came out blank; one console's stream error showing on every console's Play page.
- **Updates:** "Check for updates" no longer forgets an update that is already downloaded.
- **Building images and packages on Windows:** a finished build is no longer deleted when an antivirus or indexer holds the file for a moment; the rename is retried and the file is kept.
- **Saved servers:** FTP copies no longer hang at 100%; some FTP listings no longer hide files; copying a server folder to this computer no longer overwrites a file whose name differs only in upper and lower case, and downloads from the PS5 refuse that case with a clear message.
- **Linux AppImage:** Open folder, keeping the PC awake during a transfer, and finding a leftover engine now work on systems where they silently did nothing.
- **Android:** Reset PS5Upload no longer fails half way.
- **On the PS5:** cheat, crash-guard and Remote Play PIN messages now appear on the TV; one broken cheat no longer blocks turning the others off; snapshots no longer mix up files whose paths look alike; on a full drive, re-registering a game no longer empties its icon and details, and fan settings are no longer lost; the shell's `cp` no longer empties a file copied onto itself.
- Many smaller fixes from a full review of the app, the engine and the PS5 helper. The helper changes have not been run on a console yet.

## 12.6.11

**Fixes**
- **Extracting a RAR that doesn't fit is refused at the start, not at 99% (#869).** A 150 GB multi-part RAR extracted for over two hours, then failed because the drive was full. The PS5 now adds up the files in the archive first, which takes a few seconds, and says right away when the drive has too little room. This works for RARs that are not "solid" (the usual kind for games); a solid one is still checked file by file as before. Not yet tried on a console.

## 12.6.10

Three fixes from reports.

**Fixes**
- **Game frame rate on firmware 4.x (#865).** It said the console gave no frame count. A bug report from a 4.03 console showed that this firmware keeps the count in a different place, and the app now reads it there. Checked against that report's numbers (60 in a 60 FPS game), not yet on a 4.x console of our own: if it still shows nothing, please send another report.
- **Phone: the "Moving" line in Files is readable (#794).** While a move or copy ran, "Moving" was squeezed to a few letters a line beside its figures, and the speed was split from its unit ("252" on one line, "MiB/s" on the next). The figures now go below when they don't fit, and each one stays whole. The Files queue also showed a second **Resume** button under a paused item that did nothing; it only shows now when it would start something.
- **Windows: no more command window flashing up every 30 seconds.** With Tailscale installed, a black window briefly popped up on screen each time the app checked Tailscale for consoles. It now checks in the background without opening a window. Thanks to Giiy0 for the fix (#866).

## 12.6.9

A full check of the app, the engine and the PS5 helper, with the fixes it turned up, plus three reports from users.

**Fixes**
- **Uploads stuck at 1.5 MiB/s on Windows.** Scrolling the mouse wheel over the upload speed limit box changed it, so scrolling through Settings could set a limit without you noticing. The wheel no longer changes any number box. While a limit is on, every upload now shows it next to its speed ("limit 1.5 MiB/s"), and a slow upload held back by the limit says so with a **remove limit** button. If your uploads are slow, look at Settings › Uploads › Speed and set it to 0.
- **Set up Play: step 2 stayed red for a signed-in user (#864).** The step only turned green when the user already had an account ID, so a signed-in user who was not activated yet could never reach step 3, the step that gives them one. Step 2 now accepts any signed-in user, and while it stays open it says what the PS5 answered. Not yet tried on a PS5.
- **Game frame rate on firmware 4.x (#865): not fixed yet, but the next report will tell us why.** The bug report did not record what the console answers. It does now, so if frame rate shows nothing on your PS5, please send a new report from the Bug Report page after updating.
- **Save backups**
  - No backups were made when the computer had a system proxy set, with nothing in the status to say so.
  - Backups could not be switched off, or their settings changed, while the backup disk was unplugged.
  - With the backup server off (a NAS overnight), a failed backup was tried again every minute, copying the whole save each time. It now waits 30 minutes.
  - A backup on a server could become impossible to restore after a dropped connection, and a backup could be uploaded twice.
  - Clearing "Versions to keep" to retype it saved 1 straight away.
- **Remote Play**
  - Bitrate above 15 Mbps: when the PS5 refused it during a restart, the app said it would start again on Auto and then did nothing. Pressing Stop while connecting could also restart the stream.
  - Linux app at 1080p: a thin green line could show at the bottom edge with the new way of drawing the picture.
- **Cheats**
  - Games with a great many cheats could not be listed at all.
  - A damaged cheat file could make the helper read past the end of it.
  - Switching a cheat on without saying which one switched on the first.
- **One file or game with an unusual name could empty a whole list** (saves, screenshots, videos, search, drives, installed games): names in older Japanese or Western encodings broke the helper's answer. Such characters now show as "?".
- **Files and drives on the PS5**
  - A game image named like the console's own data drive could make that drive look like one of our mounts, with Unmount offered for it.
  - A save could show as open when it was not.
  - After a helper crash during an archive extract, the clean-up could remove the wrong folder for a destination with a line break in its name. Such destinations are now refused.
- **Upload & Install**
  - Pressing Replace twice on a big folder, or Retry while a Replace was deleting, could run two deletes or an upload over a delete.
  - Typing ".5" over a speed limit of 0 on the Upload screen set 5.
- **Send to PS5 from a game's page**
  - Choosing "As one compressed image" and then picking a package or an archive tried to build an image from it.
  - A package in several parts could be queued twice.
  - Send did nothing when the web page was open in two tabs; it now says which tab runs the queue.
- **Trophy repair:** when the PS5 refused Undo (a game was open), there was no way to try Undo again.
- **Settings shared between devices:** a setting changed while the app was syncing could be lost or overwritten by an older value.
- **A shared save from someone else could write outside its own folder on Windows.** Now refused.

**Behind the scenes**
- Releases: a pull request can no longer be merged while its checks are failing, a slow package server no longer stops a release (and a fix for one now reaches a release that is already tagged), and builds wait for the PS5 helper build instead of giving up while it is still queued.
- A test that failed now and then for no reason (the Settings tabs on a phone-width screen) was a race in the test and is fixed.

## 12.6.8

**Fixes**
- **Remote Play on Linux: no more green band under the picture at 1080p.** On some PCs the bottom of the picture came out as a solid green strip covering part of the PS5's menu. The app now checks that each frame came through whole, and if it didn't, it switches to a way of drawing the picture that does. Not yet tried on an affected PC: if you still see the band, please send a bug report from the Bug Report page.

## 12.6.7

The same as 12.6.6, which could not be published.

**New**
- **Send a package to the PS5 as a file.** On a game's page, a package now has **Send to PS5** too, for Kraken Mount users who mount packages instead of installing them. When Kraken Mount runs on the PS5 and can mount that package (a PS5 game in one file), Send to PS5 is the main button and puts it straight into Kraken Mount's folder, and Install moves to the **…** menu. Otherwise Install stays first and **…** › **Send to PS5 as a file** is there. Nothing is installed; Kraken Mount picks it up on its next scan. Packages on a server or NAS work the same way.

## 12.6.6

Not published: the Linux build machine could not download its packages. Everything in it is in 12.6.7.

## 12.6.5

Save backups on a PS5 drive, a higher Remote Play bitrate, Files remembers where you were, and a fix for Android with three or more consoles.

**New**
- **Save backups on a PS5 drive.** Save Data › Automatic backups › **Also keep a copy on a PS5 drive**: pick the M.2 or a USB drive, and every backup is copied there too (checked against the original), so resetting the internal drive doesn't take your saves with it. The copies show in each game's backups, marked "On the PS5", and restore like any other. Not yet tried on a PS5.
- **Remote Play bitrate up to 50 Mbps.** Play › Picture › Bitrate now goes past 15 Mbps, and while streaming it shows what the PS5 is actually sending. Higher needs a fast, wired network, and the PS5 may send less than you pick; if it won't start the stream at that rate, Play goes back to Auto once and says so. Not yet tried on a PS5 above 15 Mbps.
- **Files: back to where you were.** Going back out of a folder highlights the folder you came from, scrolls to it and puts the cursor on it, so Enter opens it again (also in Minion's Files and the folder pickers). Arrow keys move between rows.
- **Windows: the engine on its own explains itself.** Double-clicking `ps5upload-engine-…-windows-…exe` (the engine for servers) now says what it is and points to the app installer, instead of seeming to do nothing. The release page lists which file to download.

**Fixes**
- **Android: the app squeezed into a corner (#856).** With three or more PS5s saved, the console strip at the top scrolls sideways, and hidden labels for screen readers in it sat past the right edge of the screen. Android then laid the whole app out wider than the phone, which pushed the tab bar off the screen and, on some phones, shrank the app into the top-left corner. Those labels now stay inside the strip, and nothing on any screen can widen the page that way again.
- **Docker updates no longer pile up old images.** `docker compose pull` kept every replaced image (about 170 MB a release) until someone deleted it by hand. The update command the web UI shows, and the one in the FAQ, now ends by removing the ps5upload images no container uses; other images are left alone. Thanks to kh-mitya (#857).

## 12.6.4

Trophies after offline activation, a cleaner Payloads page, and fixes from an audit.

**Fixes**
- **Trophies stop after offline activation (#853).** Activation gives the user a new account, but the trophy files of games they already played kept the old one, so the PS5 stopped recording trophies for them. Activation now updates those files too, after backing them up (to `/data/ps5upload/backup/trophy/`). Users activated before this get **Repair trophies** on the Accounts screen: it shows what would change first, applies it, and can be undone. It won't run while a game is open. Not yet tried on a PS5: restart the console after a repair, and tell us if trophies don't come back.
- **Payloads › On your PS5 and the Running tab:**
  - **Stop:** a stop the PS5 refused was shown as done, and Restart then relaunched anyway. A failed Stop now says so.
  - **Lists that lagged behind:** after Stop, Launch, Delete or a boot-list change, and after switching consoles, the lists now update at once.
  - **Payload Manager card:** boot-list entries whose file is gone show up so you can remove them, and "starts at boot" shows only while the boot list is on. Launch on a payload that's already running is no longer the main button.
  - **Where each payload came from** is said correctly in every case.
- **Upload:**
  - Before an upload, a folder that's already on the PS5 offers **Merge into it** (files with the same name are replaced, others stay). **Replace** now always means the old copy is deleted first.
  - **Replace** on a failed upload no longer risks putting a leftover from an older, abandoned upload in place.
  - **Another folder** works for archives that unpack straight into a folder.
  - The Kraken Mount folder suggestion no longer sticks to the whole batch.
- **Save sync:** a console can no longer be paired with itself after switching consoles; Stop asks first; removed pairs and "Not now" stay that way.
- **Convert on the PS5:** a running conversion's files are no longer cleaned up after a clock change and a helper update; its progress no longer jumps around.
- **Stop or Remove PS5Upload** now holds back new transfers and file actions until it's done, and says when a stop is already running.
- **The file browser** no longer stalls on a network share that doesn't answer.
- **ShadowMount+ and np-fake-signin:** the screen shows which copy will be sent, with **Choose file…** to send another.
- Smaller: plain messages instead of codes, a frame-rate fix after a game pause, hints that don't name firmware versions.

**Faster releases:** a release no longer waits for `main`'s CI when its PR already passed on the same code, the virus scan runs while builds finish, and CI caches stop wiping each other out.

## 12.6.3

A clear way to replace a game that's already on the PS5, and faster checks behind the scenes.

**Changed**
- **Already on the PS5? Replace it right there.** When an upload finds its game already in that folder on the PS5, the failed row now has **Replace** (it asks first, naming what gets deleted) and **Upload somewhere else**, instead of a message telling you to "choose Override" with no button to press. When the whole folder had already arrived, Replace puts it in place without sending it again. Before an upload, the question now reads "Already on the PS5: … in …" with **Replace**, **Resume**, **Another folder** and Cancel. The word "Override" is gone from the app.

## 12.6.2

Clearer Payloads › On your PS5, and what to do with PS5 fake packages on newer firmware.

**Changed**
- **Payloads › On your PS5 shows each payload once, and says who started it.** A payload saved in your Payload Manager list that is running now shows on its own row ("● Running · PID", where it came from, Stop) instead of a second card below. What's left below sits under **Also running**, and every running payload says where it came from: your Payload Manager list, PS5Upload's own helper, the payload loader, or started outside Payload Manager (your jailbreak, an autoloader or a file you sent). The Payload Manager card reads "4 saved · 2 running" when closed, and each Payloads tab says what it's for: On your PS5 is your payloads, Running is every process on the PS5. (#846)
- **PS5 fake packages on firmware above 11.60:** an installed PS5 fake package still doesn't start there, and the app now says what to do instead: mount the package with **Kraken Mount**, and the game plays straight from the `.pkg` with nothing installed. Full support for installed packages on that firmware, through the A53 patches, is coming. The Install, Convert and launch messages, the README and the FAQ all say so.

## 12.6.1

Every disk in the file browser, a note when Kraken Mount needs an update, and the frame rate on older firmware.

**Changed**
- **Every disk in the file browser:** when the app browses the computer the engine runs on (the web UI, Docker, or a phone using a PC), it now lists every mounted disk next to the home folder: other internal disks, USB drives and network shares on Linux, the disks in /Volumes on a Mac, and every drive letter on Windows. Before, only the home folder was there.
- **Kraken Mount older than 0.2.1:** the Kraken Mount cards (Install package, and Payloads › On your PS5) now say when it should be updated. Kraken Mount 0.2.1 gives a mounted package the save data image, artwork and trophy files a package keeps only inside it, so saves and trophies work for packages Convert makes.

**Fixes**
- **Game frame rate on older firmware:** on some consoles (seen on firmware 4.x) the PS5 answers the frame count request but the count never moves, so the frame rate always read 0 and a capture filled up with zeros. It now says the frame rate can't be read on that console's firmware, and keeps no rows of zeros. A game that really stalls after showing frames is still recorded as 0. (#848)

## 12.6.0

Keep saves in step between two PS5s, copy a `.pkg` instead of installing it, and payloads now come from you: the app no longer downloads them. Checked with the automated tests; not yet tried on a PS5 unless it says so.

**New**
- **Save sync between two PS5s** (Saves › Save sync): pair a user on one PS5 with a user on the other, press **Check now**, and see for each game whether the saves are in step, newer on one side, or changed on both. **Sync selected** copies the newer save across; the save it replaces is backed up first. When you close a game whose save changed, the app asks whether to send it to the other PS5. Nothing is ever copied without you saying so, a console that is off or resting is never woken, and when both sides changed you choose which one to keep.
- **Copy a `.pkg` as a file:** on the Upload screen each package can be **Installed** (as before) or **Copied as a file** to a folder, for Kraken Mount and anyone who keeps packages on a drive. The choice is remembered. When Kraken Mount runs, the folder it scans is filled in.
- **USB payload stick:** add payload files from this computer, not only ones already in the app.

**Changed**
- **The app no longer downloads payloads.** Get kstuff, ShadowMount+ and the others from their project pages and send the file. The Catalog is now a guide with each payload's project page and **Send a file…**; the setup wizard asks you to pick your kstuff and ShadowMount+ files. Copies the app already saved keep working. "X is out" notices stay and link to the project page.
- **Front light buttons are back** (Hardware). On some consoles the light doesn't change (seen on a PS5 on firmware 13.60), but owners of other consoles told us it works for them. (#840)
- **Payloads › On your PS5:** two kstuff builds the console can't tell apart now show as one "kstuff-lite" card that says so; Kraken Mount gets its own card, even when the console lists it as `payload.elf`; and each unnamed `payload.elf` has its own card, so **Stop** ends only that one. (#846)

**Fixes**
- **After a wake:** the PS5Upload helper now waits until the console has settled (about a minute) before it starts the keyboard and mouse helper or swaps elfldr. A PS5 that shut down soon after Play woke it may be helped by this; we could not reproduce that crash ourselves. (#842)
- **Convert, package metadata:** a debug package that keeps `sce_sys/param.json`, `sce_sys/trophy2/trophy00.ucp` or `sce_sys/uds/uds00.ucp` only in its container now unpacks them too. An image built from such a package no longer mounts and then fails to register with "missing/invalid param.json". Thanks to MayHappybb (#845).
- **Remove PS5Upload** now refuses while the PS5 is installing a package, converting a game or extracting an archive, and says which; a stop or removal also keeps the queue from starting a transfer meanwhile.
- **Busy messages** name what is really busy: a conversion no longer shows up as "another install is running".
- **Stop helper** shows the real error; "pair with this console" only when pairing is the reason.
- **A refused install** (the PS5 was busy) keeps the package the Library downloaded.
- **zstd runtime** is put back on the PS5 after Remove PS5Upload, and a stop can no longer cut its upload short.
- **Convert:** the command line and the app no longer delete each other's unfinished output; progress no longer jumps back between stages (Minion too); a stopped job reads Stopped, not failed; Minion no longer says "another conversion is running" after a power loss; a package build can't replace a file that appeared at the last moment.
- **Editing an image in place:** progress moves while a file is written in, and an upload of the same image waits instead of sending a mix of old and new bytes.
- **Saves:** a failed Restore to another user says the save there before is back; switching automatic backups on backs up at once, not after the first interval.
- **Payload Manager and On your PS5** no longer show the previous console's list after a switch, and ask for release info once instead of over and over.
- **Kraken Mount:** pausing or stopping the upload no longer leaves "Put a package on the PS5 to mount" spinning; an error on one file keeps the others' results.
- Smaller: the Update button in Convert's zstd runtime tool follows the picked game; Uninstall waits for the mounter check; Remove PS5Upload says "Removing…" only after you confirm; a Join waits until Remote Play has really stopped; and several messages that showed raw English or "Error: …" are fixed.

## 12.5.1

A big Convert update: zstd packs for every PS5 game, packs in every image format, converting straight from archives, editing an image in place, converting on the PS5 itself from Minion, and mounting a debug package with Kraken Mount instead of installing it. Checked with the automated tests; what was tried on a PS5 is said below.

**zstd packs**
- **Runtime 0.4.1:** new zstd packs get ampr-emu-ng 0.4.1, which starts very large games that 0.4.0 refused with "index tables need … MiB, over the 48 MiB" (Final Fantasy XVI, Demon's Souls, Returnal, God of War Ragnarök and others). A game already packed with 0.4.0 is offered **Update the zstd runtime** in Convert.
- **Any PS5 game:** zstd packs now work for games that don't read their files through AMPR too; the runtime goes in with them. This is new and not tested on every game, so keep the original until the packed one has started.
- **Pack rules:** a pack profile can now choose which files stay unpacked for zstd packs, as it already could for LZ4.
- **`.ini` files stay unpacked,** so `dlc_emu.ini` and other settings files can still be edited.
- **Unpack:** Convert can turn a game in LZ4 or zstd packs back into plain files.

**Convert**
- **Remove backport libraries:** a new option for images and folders leaves a game's backport libraries out and keeps its emulators. It says why when it can't, which is the case for most backports that lowered the game's SDK version.
- **Move the source to the Trash once verified:** a new option, off unless you tick it for that one conversion. The source goes to the Trash or Recycle Bin only after every byte of the output has been read back; nothing is ever deleted for good.
- **Patch packages:** a PS5 update `.pkg` can now be inspected, browsed and unpacked to a folder. Only the files the patch fully contains are shown, and the app says which ones need the base game. A patch can't be made into an image or a package on its own.
- **Trophy files:** unpacking a package now keeps `nptitle.dat` and `npbind.dat` when the package stores them only in encrypted form.
- **`.ffpfsc` straight to the PS5 or a server:** a compressed image can now be saved there directly. It takes about twice as long, because it is compressed twice (once to work out its size).
- **LZ4 packs sent straight to the PS5 or a server** no longer need free space on this computer for the packs.
- **Packed games' file lists:** a game whose file list the zstd or LZ4 runtime would reject is stopped before it's built, with the reason, and Convert warns about a game that already has one. A package made from a game in zstd packs now keeps its packed files' list, and **Rebuild AMPR index** works on games in zstd packs.
- **Straight from an archive:** a game image or folder is made straight from a `.zip`, `.7z` or `.rar` (multi-part too), with nothing unpacked first, so no extra disk space is needed. An archive holding a game image, or a build with an update merged in, still unpacks first.
- **Packs everywhere:** LZ4 packs now go into `.ffpkg`, `.ffpfs` and game folders, not only `.exfat`; LZ4 and zstd packs work inside a compressed `.ffpfsc`; and a packed `.exfat`, `.ffpkg` or `.ffpfs` can be saved straight to the PS5 or a server. Packed images are now also checked by reading every file back through their packs, and they get their final name only after that check.
- **Command line:** `ps5upload-engine convert <game> --to exfat|ffpkg|ffpfs|ffpfsc|folder|pkg --out <folder>` and `ps5upload-engine inspect <game>`, with `--json` for scripts. On Windows the output shows only when redirected to a file or another program.

**Images**
- **Rename and New folder** when you look inside an image and write an edited copy.
- **Apply in place:** when you look inside an image, your changes can now be written into the `.exfat` or `.ffpkg` itself instead of a copy, when they fit its free space (the image never grows). `.ffpfs` takes deletes, renames and replacements that fit. An undo journal is kept beside the image while the change goes in: if it's interrupted, the image is put back as it was the next time it's opened. Every changed file is read back and the image is restored if anything doesn't match. The edited copy stays the default. Tested on test images only, not yet on your own games, so keep a backup of an image you can't replace.

**Mount a package with Kraken Mount**
- **Recognised:** PS5Upload now sees whether Kraken Mount or ShadowMount+ runs on your PS5, and offers what that one can do.
- **Mount instead of install:** with Kraken Mount, a PS5 debug package can be put on the PS5 to mount instead of installed, from Install Package or right after Convert. It goes into the homebrew folder of the package drive, and Kraken Mount puts it on the home screen. PS4, retail, update and add-on packages still install.
- **Library:** games Kraken Mount mounts show "Mounted by Kraken Mount", and removing one goes through Kraken Mount (the confirm names the file that will be deleted).
- **Safe together:** PS5Upload no longer starts ShadowMount+ while Kraken Mount runs, and the zstd runtime check also covers Kraken Mount's runtime folder.
- Not tried on a PS5 with Kraken Mount yet.

**Convert on the PS5 (Minion)**
- **Convert in Minion:** a new Convert section on the PS5's own Minion page turns a game folder, image or `.zip`/`.7z` already on the console into an `.exfat`, `.ffpkg`, `.ffpfs`, `.ffpfsc`, a debug `.pkg` or a folder, with zstd packs if you want, without a computer. A `.rar` has to be unpacked first there. Progress, Stop and a read-back check work as on the computer, and nothing is left behind when a conversion is stopped.
- **zstd on the console:** PS5Upload on your computer puts the zstd runtime on the PS5 when it connects (or with **Put the zstd runtime on this PS5** in Settings › This PS5 › Minion); nothing is downloaded on the PS5.
- **Tried on both our PS5s (FW 13.60):** every output format from a small game, a 30 GB game made into an `.ffpkg` with every byte checked (about 6½ minutes), a 21 GB game into zstd packs (about 4½ minutes), Stop at 10 %, 50 % and during the check, and the helper being replaced in the middle of a conversion. Not tried yet: starting a game from an image made on the console, a USB drive that is full or FAT32.

**Also**
- **Convert** shows only the AMPR emulator choice that applies: with zstd asset packs, ampr-emu-ng goes in with the packs and the other emulator options are hidden; "Put ampr_emu 0.4.2.1 into the image" shows only under LZ4 packs; "Rebuild AMPR index" shows only for games that read through AMPR. (#828)
- **Automatic save backups:** choose how often they run, from every 5 minutes to once a day (10 minutes unless you change it).
- **Hardware:** the front light buttons (Light off, Light back to normal, Brightness) are removed: they did nothing on the PS5. The beeper stays. (#840)
- **Consoles** shows the PS5 picked at the top of the app. Click another PS5 at the top to see its details.

**Fixes**
- From a review of everything in this release: a stopped or interrupted conversion no longer leaves a finished-looking but unchecked image behind; a folder you named `X.partial` is never removed by a conversion to `X`; an image left half-edited by a crash is put back before anything reads it; an archive's password is no longer kept in the queue file; and Convert's folder button, the image browser and a `.rar`'s password for folder builds work as they should.
- A game folder with unusual characters in its `param.json`, or a damaged `eboot.bin`, could crash the engine during conversion. Found by new automated fuzz tests; it now reports the problem instead.
- The app could offer to add a phone or computer running PS5Upload over Tailscale as a PS5. Only real PS5s are offered now.
- **Put on the PS5 to mount** asks before replacing a package with the same name, and stopping a `.pkg` check or a `.zip`/`.7z` look-inside now stops it.


## 12.5.0

Withdrawn the day it came out. Everything in it is in 12.5.1.

## 12.4.23

Fixes from a review of everything changed since 12.4.10. Checked with the automated tests; not tried on a PS5.

- **Restore a save to another user:** if the last step failed, the other user's own save was not always put back, and with an older helper on the PS5 the restore started before finding out it could not finish. It now checks first, and always puts their save back.
- **Remove PS5Upload from a PS5:** when the helper was slow to stop, it could exit before PS5Upload's files were all removed, after the app had already said it was done. The files are now always removed first.
- **Convert:** a game with a non-English file name of a certain length could not be checked at all. Pressing **Update the zstd runtime** or **Add the AMPR emulator** and then picking another game no longer shows the first game's result under the second. The ShadowMount+ emulator check no longer reads a PS5 that didn't answer as "nothing to warn about". An image already on the newest zstd runtime no longer gets a needless backport folder.
- **Share:** opening the same share link a second time, or a second link while one is being received, now fills the form instead of being dropped.
- **Payloads:** checking for updates fetched every payload source once per payload, and could show one source's error on another source's payloads. Payloads from a source now show where they come from in the playlist picker, and Remove can't be pressed twice.
- **Tailscale:** a pause the PS5 refused is no longer shown as paused.
- **Play Together:** the log now names the port really in use when the chosen one is taken, and the router note is left out when there is no port to name.
- **Files:** "Search all drives" with an empty search box no longer clears what you typed in the Search view.
- **FAQ:** new entry on how to convert a game to zstd packs in Convert (it works the same in the Windows, macOS and Linux apps).
- **PS5 helper:** changing a save's owner now takes the same lock as every other identity change, save details with long non-English text no longer break the reply, and an icon that could not be shown again stays on the list to retry.

## 12.4.22

- **Games in zstd packs that hang at startup (ASTRO BOT and others):** the zstd runtime (ampr-emu-ng) that went into packed games could be 0.3.2, and versions before 0.3.4 hang some games at startup. New packs now get 0.4.0 or newer, and so does **Add the AMPR emulator** when you pick ampr-emu-ng.
- **Update the zstd runtime:** open a game that's already in zstd packs in **Convert**. If its runtime is old, missing or the LZ4-only ampr_emu, a new button puts the newest ampr-emu-ng in. A folder is changed in place. An image on the PS5 isn't changed: the runtime goes in a ShadowMount+ backport folder. Not yet tried on a console.
- **ShadowMount+ emulator check:** with emulator updates on, ShadowMount+ puts its own `libSceAmpr.sprx` into every game in place of the game's. If that file can't run zstd packs, Convert now says so for a game on the PS5, and how to turn it off.
- **Security update:** updated the SSH library used for SFTP connections to fix two low-severity security issues. Nothing changes in how the app works.

## 12.4.21

- **Remove PS5Upload from a PS5:** a new button in Settings › This PS5 takes PS5Upload off a console you are done with. The PS5Upload Minion tile, PS5Upload's own files on the PS5 and the copies of the helper your loaders start at boot all go, and icons it hid are shown again. Games, saves and other payloads stay, and you can keep the save backups made on the PS5. The copy of your account kept from Play's offline sign-in (to undo it) always stays. Sending the helper again afterwards connects straight away. A folder of PS5Upload's that the PS5 still has in use (like the Minion tile's) is left in place rather than deleted. Before this, a deleted Minion tile came back whenever the helper started again.
- **Play setup:** the rest-mode step (Stay Connected to the Internet, Turning On PS5 from Network) is now marked optional. It is only needed to start Play while the PS5 is in rest mode; if you turn the console on yourself, you can skip it.
- **Payload Manager:** keeping the stored helper up to date could write the helper over PS5Upload's own copy of elfldr in Payload Manager (`ps5upload-elfldr.elf`). That file is no longer touched.

## 12.4.20

- **Payloads:** add a whole list of payloads at once with **Payload sources**: paste the address of a list in Payload Manager's format and its payloads show up in the catalogue. A payload is only shown when the list gives its checksum, and a download that doesn't match is refused (#829).
- **Extract on the PS5:** extracting archives, RAR sets most of all, is much faster: the extractor now writes to the drive in large pieces instead of many small ones, and the RAR decoder works faster. Not yet timed on a console (#826).

## 12.4.19

- **Cheats:** switching a cheat on or off could fail with "location 1: bad offset" and garbled text, even with a correct cheat file. Fixed (#824).
- **Cheats:** the cheat list counts switched-on cheats correctly for games with more than one cheat file.
- **Cheats:** a cheat file with an extra section after its cheat list no longer shows a phantom cheat, and a `}` in a cheat's name no longer cuts it short.
- **Cheats:** a cheat that was switched but couldn't be saved now says so, instead of "could not switch".
- **Cheats:** a very large cheat file can no longer use up the helper's memory.
- **Minion › Saves:** switching user while saves are still loading no longer shows the other user's backups, and an old error goes away once saves load.
- **Minion › Files:** big reads and downloads are no longer cut off on a slow drive or weak Wi-Fi. Running out of memory now says so instead of "not allowed".
- **Minion › Home:** the "USB drive plugged in" card is spaced properly in the PS5 browser.
- Writing a file onto a folder's name is refused cleanly, and a full drive is reported as full.

None of these were tried on a console yet.

## 12.4.18

Play Together:

- The invite panel now says what your router did for friends on other networks: it opened a port, it opened one but another router or your provider sits in front of it, or it opened none. When it didn't, the panel says which UDP port to forward to this computer (#822).
- The port friends connect to now stays the same every time, so a port you forward on your router keeps working. You can pick your own in Settings › App › Play Together.

Tailscale:

- Pausing Tailscale on a PS5 that is off or not answering is no longer lost: the app keeps the pause and applies it as soon as the PS5 answers again. Switching it back on cancels it. A pause already stays through restarting the app, sending the helper again and restarting the PS5.

## 12.4.17

Play Together:

- Internet invites now connect over IPv6 too. If your internet provider shares one IPv4 address between many homes (CGNAT), so ports can't be forwarded, a friend can still join directly when both of you have IPv6, as most mobile networks and many home providers do. The friend's row shows "Internet direct · IPv6" when it is used. Share links between two computers use IPv6 the same way. Tested on this computer only so far, not across two real homes.
- When a friend can't connect from their network, the panel now says Tailscale always gets through.

Files:

- Search can stay in the folder you have open instead of every drive: pick "This folder" next to the search, or "Search this folder" in the ⋯ menu. The search box then says "Search this folder" (#819).

## 12.4.16

Uploads:

- The check that reads large files back on the PS5 now also checks a part of a file that had to be sent twice, once its second copy reaches the drive, so a fault in that second write is caught (AVA1 1.0.10).

Security:

- The console shell (the Shell page) can no longer read, change, move or delete the folders where the helper keeps this console's identity key and your saved network-share passwords. Every other file tool already refused them.

Share:

- The "Expires in" time on a share link counted down twice as fast as it should, so a link with hours left could look as if it was about to expire.
- On Windows, a shared file or folder named like a Windows device (such as `NUL.pkg` or `CON`) is now saved under a safe name instead of failing to arrive.

Games:

- When the grid reuses a tile for another game while its cover is still loading, the old game's cover no longer appears on the new one.

## 12.4.15

Play Together:

- "Block PS & Create for friends" now does what it says: a friend gets one press of PS to pick a user on the TV, and once they pick one (PS, then ✕), PS and Create are off for them. Before, both kept working for the first minute after joining, and again for a minute whenever their controller was set up again, such as after the stream restarted. A friend who closes the user picker without choosing is also no longer locked out, and Create is off while they pick. (#720)

Share:

- The Share page now uses the whole window, like the other pages.
- Opening a second share link while the Share page is already showing now puts that link in the box. Before, it was dropped and the box kept the first one.

## 12.4.14

Share:

- The Share page now lines up with the rest of the app. The box for opening a friend's link sits on the left like the other pages, and beside it are three short steps on how sharing works, with a button to choose a game to share from, and your past shares (now always shown, even when there are none yet).

## 12.4.13

Cheats:

- Cheats that write to many places, like a game's "Master Code", now apply. A cheat could hold 32 places and about 8 KB of text, and anything bigger was refused with "cheat has more locations than the engine can hold". It can now hold up to 4096. The Master Code for The Blood of Dawnwalker has 37, and the game's other cheats need it switched on first. For #811.

Files:

- Files downloaded from the PS5, such as video clips and screenshots, now keep their date and time from the PS5. Before, they showed the time of the download. Zip downloads keep the dates too. For #812.

## 12.4.12

Save Data:

- Restore to another user now works for a user who has no save of the game yet, or is missing one of its save slots. The backup becomes that user's save: the app rewrites who owns it (the account and user inside the save) and adds it to that user's saved data on the PS5. Before, you had to start the game as that user and save first. For PS5 saves; the user needs at least one PS5 save of any game on the console. In our test on firmware 13.60, a save made on one PS5 loaded in the game on another PS5 for a user who had never played it. For #809.
- A backup made on another PS5 is no longer refused. A PS5 save opens on any console; what stops it loading is who owns it, and Restore to another user takes care of that.
- When a backup can't be opened, the message no longer guesses it was made on another console.

Games:

- With ShadowMount+ not running, Mount on a disk image now asks first when the image holds a packed game (LZ4 or zstd), since such a game needs ShadowMount+ to run.

## 12.4.11

Remote Play:

- Fixed the picture hitching every few seconds when Settings › Video decoding is set to the system's media player. The player asks the PS5 for a fresh full picture about every 12 seconds to tidy its buffer, and the app held back all pictures until it arrived, about a second each time. Pictures now keep coming. Thanks to SailorJill for the reports that showed it.

Games:

- On a PS5 with more games than the app can check at once, a game's page now says it couldn't tell whether the game needs backporting, instead of quietly showing no Backport button.

Play Together:

- The log now always says whether a friend's picture and sound travel on the fast path or the slower fallback, so a bug report shows it.

## 12.4.10

This release is the result of a full review of the app, the engine and the PS5 helper. Most of it is small fixes for rare cases.

Play Together:

- Fixed the picture skipping for friends at higher quality (like the default 15 Mbit/s) when the game is busy. The app could only send about two thirds of what a 15 Mbit/s picture needs, so pictures were dropped. In our test on this computer at 15 Mbit/s, about half the pictures were dropped before and none after.
- On a home connection that can't carry the quality you chose, the app now backs off by itself instead of flooding the link. Lowering the quality is still the fix for a slow link.
- The numbers shown for a friend's connection (lost packets, round trip) were sometimes the sound's, not the picture's. Fixed.
- On a phone, starting Play Together keeps trying while the game is still starting, and says what it found if it can't.

Files and the console shell:

- Actions in Console Files, Saves and game rows always act on the folder that was open when you asked, even if you browsed elsewhere while a dialog was up.
- "Show on TV" no longer changes the folder under a text file you're editing.
- Moving something onto a drive's mount point is refused instead of attempted.
- The shell's `mv` works from the folder you're in, never renames across drives, and says so when the file isn't there. `cat` and similar commands refuse devices and pipes.
- Changing permissions on a whole folder skips links.
- Mounting an image twice at once, or onto a folder that's already a mount point, is refused. Unmounting an image can no longer unmount the drive underneath it.

Accounts and saves:

- Delete User now asks whether to delete that user's saves too. The default keeps them.
- If a save was left open when the helper was updated or re-sent, the next one you open closes it first and keeps its copy (as `.unsaved` in `/data/ps5upload/save_open`). Before, the new save was mounted on top of the old one.

Installs, Convert and Workshop:

- If the app can't confirm an install finished, it keeps the package instead of deleting it.
- If a dump swap can't be confirmed, your dump stays parked and you choose what to do.
- Broken or hand-crafted packages and images now give an error instead of crashing the app or using huge amounts of memory.
- SDK Changer keeps a durable backup and restores from it. A launch error from the PS5 is shown as the error it is.

Sharing and server sources:

- Copies from a server always copy the whole file, a stopped Share can be cancelled cleanly, and odd file names from the other side can't land outside the folder you chose.
- Leftover temporary files are cleaned up by age, so a second running copy of the app doesn't lose its files.

App:

- Bug reports hide more private details (keys and tokens inside settings).
- The update check retries, and the confirm dialogs focus Cancel first.
- On a phone, the Files queue row no longer squeezes its text beside the buttons.

## 12.4.9

Upload:

- Upload with unpacking on the way now takes tar archives: `.tar`, `.tar.zst`/`.tzst`, `.tar.gz`/`.tgz`, `.tar.xz`/`.txz` and `.tar.bz2`/`.tbz2`, plus a single `.zst` file and zip archives compressed with zstd. They're unpacked on your computer or phone as they're sent, so the PS5 gets the files, not the archive. zstd unpacks at over 1 GB/s on a recent computer, so your network sets the speed. A plain `.tar` isn't decoded at all, and an interrupted upload picks up inside the file it stopped at.
- An archive packed with zstd's "long" mode that needs more memory than this device can give is refused with a message that says how much it needs, instead of running out of memory.

## 12.4.8

Files:

- Extracting a RAR archive on the PS5 no longer fails with "Declared dictionary size is not supported". Archives packed with a large dictionary (up to 4 GB, common for big games) now extract on the console. Tested on a PS5 Pro with a 4 GB-dictionary multi-part archive.

Upload:

- "Send it as one game image" now builds the image in Workshop's Output folder, and shows it with a Change button. Before, it always built it in your Downloads folder, with no way to pick another drive.

## 12.4.7

Play Together:

- Fixed the picture stuttering for friends on your home network, mostly at higher quality (like the default 15 Mbit/s). 12.4.5 only got part of the way: the app still held the picture to about 8 Mbit/s on a fast network and dropped pictures whenever the game got busy. Friends on your home network now always get the full rate while the connection stays clean. Tested on a PS5 Pro at 15 Mbit/s: no dropped pictures.

Files:

- Extract can now put an archive's contents in any folder on the PS5, on any drive: from an external drive to the internal one, for example, and into a folder you name. The extract dialog has an "Extract to" choice (it still starts at the archive's own folder), shows the free space on the chosen drive, and offers to merge if that folder already exists. This works on the console's own file page too.

## 12.4.6

Phone app:

- Fixed text squeezed into a column one letter wide in some menus on phones (Network Shares, Shared Folders and others). When a label and its buttons don't fit side by side, the buttons now move below the label.

Network shares:

- Fixed "Can't reach NFS: that program isn't available on this port" with many NFS servers (Linux, NAS, Windows). The app now finds the server's mount service over UDP as well as TCP, and when it still can't, the message says which service and port to check.

## 12.4.5

Play Together:

- Fixed friends' picture lagging behind, even on a fast home network. On a quiet screen (a menu) the stream sends very little, and the app wrongly took that as a slow connection. When the game got busy again, it held the picture back while it caught up, so friends fell seconds behind. Friends on your home network now get the full rate all the time, and friends over the internet get it back as soon as their connection shows it can carry it.
- After "Lower quality" restarts the stream, Play Together now reopens by itself instead of saying it couldn't start.
- When the PS5 accepts a Remote Play start but never finishes it, the app now says so and what to check (the TV may be asking something, or a game started by another user may be holding it up), instead of only "The stream stopped".
- The stream's status bar no longer shows 0.0 Mbit/s and a decode time of 0 ms when the system's media player shows the picture. The light bar's dot is now visible on the dark bar too.
- A friend whose connection can't keep up with the stream no longer falls further and further behind. Their picture now skips ahead to a fresh one, so the delay stays short instead of growing to several seconds. You and other friends aren't affected. A very slow connection still shows a choppy picture; lowering the quality (offered in the Play Together panel) is the fix for that.

Convert:

- The image options now explain the asset packs (LZ4, zstd): why they aren't offered for a game, and that a packed game only plays when ShadowMount+ mounts it. A "Which image should I make?" note explains the image types and compression in plain words.

Games:

- Disk images that ShadowMount+ mounts under the game's name are now linked to their game, so they show its title and cover instead of "not linked to a game". Thanks to kh-mitya.
- On a game's page, the Consoles card no longer squeezes a console's name into a column one letter wide. Thanks to kh-mitya.

PS5 helper:

- After PS5Upload updates its helper in a Payload Manager slot, Payload Manager now shows the right version, and no longer offers an older release as an "update". Thanks to kh-mitya.

## 12.4.4

Transfers:

- The check that reads files back on the PS5 now runs while a large file is still arriving, so it adds almost no time: a 4 GiB file to a PS5 Pro took 60 s with the check, against 83 s in 12.4.3 and about 62 s with no check.
- The check now reads from the drive itself, not from a copy still held in the console's memory, so it can catch a fault on the drive.

## 12.4.3

PS5 helper and rest mode:

- Fixed a rare problem where a PS5 with Tailscale turned on could switch itself off while in rest mode. The helper's Tailscale now closes all its connections the moment the console starts going to rest, whatever starts it (PS5Upload, the console's menu, the console resting by itself, or a background download wake), and opens them again once the console is awake and settled. Each step is written to the console's power.log.

Transfers:

- Large files are now checked on the PS5 after they're written: the console reads each one back from its drive and compares it with what was sent, and a file that doesn't match is sent again. It can be turned off in Settings ("Check files on the PS5 after writing").
- A resumed conversion checks its whole image, so a source file edited between runs can't leave old and new data mixed.

## 12.4.2

PS5 helper and rest mode:

- The helper now notices a rest started from the console's own menu (or when the PS5 goes to rest by itself), not just one PS5Upload asks for. Before, such a rest could slip past it, so Tailscale stayed connected through rest and the helper's after-wake care never ran.

Helper at boot (Payload Manager):

- "Load the PS5Upload helper at boot" keeps the helper in Payload Manager's boot list: it checks the list really changed, puts the helper back on the next connection if it's missing, and offers to turn on Payload Manager's own boot list when that is off. Before, the helper could be stored but never started at boot, so Minion didn't run after a restart.

Payloads:

- Updates are offered for betas and lettered releases too (ShadowMount+ 1.7beta10 to beta11, etaHEN 2.5B to 2.5C), with no more offers to go back to an older version.
- PS5 builds are picked over PS4 ones (ftpsrv, klogsrv), and Remote Play Unlock gets its normal release, not the testing one.
- Payloads you stored in Payload Manager by hand are recognised, and Payload Manager has an Update all button that keeps each payload's place in the boot list.
- Ghostpad and HearBridge are gone from the payload list: their projects are no longer online.

Workshop:

- Picking an Output folder now turns off "Save each next to its source", so your folder is used. Before, the folder was ignored while that box was ticked.

Remote Play:

- Wake & sign in asks the PS5 to start the same way it did before 12.4.1.

## 12.4.1

Remote Play:

- Play connects again after another device or a controller at the console took the session over, or right after a Stop. Before, PS5Upload could keep failing until the PS5 was restarted while other apps got in. It now asks the PS5 to start the same way other Remote Play apps do.

Installing:

- Add-ons (DLC) no longer sit at 99%. An add-on is now treated as an add-on even when its package doesn't say so, the check after installing ends within about a minute, and an add-on that leaves no files says to look for it in the game's add-ons on the PS5.

PS5 helper and rest mode:

- While the console goes to rest and for a minute after it wakes, the helper holds its background work (fan, cheats, home-screen tile and icon fixes, its own checks) and pauses Tailscale, then picks up again. Tailscale can no longer get stuck in a busy loop when the network goes away.
- Each rest and wake is written to a small log on the console (power.log), collected by the Bug Report, so a console that switches off in rest can be traced.

Game frame rate:

- While a capture runs, Stop capture is red with a Recording label beside it.

## 12.4.0

Play Together:

- Join a friend in the app works again with the one invite link (the invite service refused the app; fixed on the service, so 12.3.0 joins too).
- Joining picks the shortest way by itself: on the host's Wi-Fi it connects straight to the host, with no internet or invite service needed; over Tailscale it uses the host's Tailscale address; otherwise it goes over the internet. Whichever connects first is used, and a reconnect tries the last good way first.
- Friends on the host's Wi-Fi now get the picture and sound the way internet friends do (a smooth, low-delay stream), with the old way kept only as a fallback. This should bring back the picture on iPhones on the same Wi-Fi.
- A friend's sound now plays through the browser's own audio playback, which should end the sound stutter on iPhones.
- The host sees each friend's connection (Good, OK, or Slow with about how fast) and which way they joined. If a friend's connection can't keep up, it offers a lower quality that fits everyone, only when you tap it.
- The Play Together panel says plainly that friends don't need Tailscale.

Remote Play:

- On a Mac, the controller keeps working after leaving full screen.
- When the PS5 refuses to start a new session, the log now says what it reported, and the stutter on older Macs is logged in more detail, to find their causes.

Game frame rate (new):

- Hardware shows the game's frame rate live, sampled once a second, and Capture records a run with a graph, min, average, 1% low and max, and a CSV to export. It reads on the console; it isn't drawn on the TV.

Go live from your phone (new):

- The iPhone and Android apps can go live by themselves, without a computer. The PS5's picture goes out as it is and the sound is converted on the phone. Keep the app open on screen while live. SRT addresses still need a computer.

Agents:

- AI agents that use the newest MCP version (like Codex with it turned on) connect again.

Website:

- Shorter: each section's extra details and the full feature list fold away until you open them.

## 12.3.0

Connecting:

- Connection shows the PS5s your Tailscale network can see that aren't on this device's list yet, with Add. No more going through Settings › Tailscale or a scan to find them. If one doesn't let this device in yet, it says where to allow it.
- When Tailscale is paused on this device, Connection offers to turn it back on.

Play Together:

- An invite link opens in the PS5Upload app again. Since 12.1 the invite is one https link for everywhere, and the app couldn't read it: the page stopped offering the app, and the app's QR scanner ignored the code. The app now joins it directly, at home or over the internet.
- The QR scanners in Join a friend and Add a PS5 say when the code in view is the wrong kind, instead of looking stuck.

Share:

- Receive moved out of Play into its own Share screen in Games & Content, with what you've sent and received. Share links and old links land there.

Website:

- New sections for every PS5 on one page and for Share, updated Play Together and Tailscale sections, and new screenshots in all 21 languages.

## 12.2.0

Your PS5s, on one page:

- Connection lists each PS5 as a card: online or not, how this device reaches it (home network or Tailscale), its helper and firmware, the ways to reach it, and the devices allowed to use it. Setup steps show only until it is ready.
- **Add a PS5** finds it on your home network and on your Tailscale network in one scan, opens an invite from another device (scan the code or paste the link), or takes an address. A PS5 found two ways shows once.
- **Invite a device**: a code and link that add the PS5 on a new phone or computer. The link only says where the PS5 is; it lets nobody in.
- With "Ask before a new device can connect" on, a new device asks and you press Allow or Decline: on any device that uses the PS5, on its card, or on the PS5's own page. A device can't allow itself.
- **Devices allowed to use it** shows how each device got in, with Revoke and Block.

Connecting:

- PS5s show as connected in about a second, not ten. One slow answer no longer reads as "Helper isn't running"; a PS5 shows as not reachable only after three checks in a row fail.
- The app opens on the screen you were last on (or Home), not back on Connection.

Tailscale:

- "Try Tailscale now" works again.
- Find your PS5 on Tailscale from a phone that was never at home, or add it by its Tailscale address.
- A PS5 shows the devices its Tailscale list turned away, with Allow and Ignore.
- Settings › Tailscale lists your devices as online, offline or connected, with Refresh.

Share:

- Homebrew is recognised by how the app was built, so homebrew that borrows a game's ID can be shared, and retail games still can't.
- Cleaner Share and Receive panels.

Fixes:

- Remote Play: full screen no longer goes black when the system media player shows the picture (#720), and Macs without WebCodecs (macOS 12) can play again (#769).
- Save Data: an edit made inside an open save is written back even when the file's date didn't change (#770).

## 12.1.0

Play Together:

- One invite link works everywhere. A friend on your Wi-Fi connects over your home network, a friend on Tailscale over Tailscale, anyone else directly over the internet; the app picks the best way by itself. Settings › App › Play Together: "Invites work: Anywhere" or "Only on my Wi-Fi".
- Over the internet the picture now comes as a video stream the browser plays smoothly: on a link that loses a few packets it goes from a few frames a second to a steady 60. If a friend's connection can't carry your stream, the panel tells you to lower its quality.
- Without internet, the invite becomes a Wi-Fi link by itself, and a friend whose page can't reach the invite service gets "Open on this Wi-Fi".
- The panel shows how each friend is connected: home network, Tailscale or internet, and the delay.

Share (new):

- Each game and Collection item has Share: send a friend your saves, screenshots and clips, which cheats are on, your controls, a note, and homebrew apps (folder, image or package). Your friend opens the link, accepts, you allow, and it goes straight between you.
- PS5Upload only shares homebrew: a retail game, its updates and add-ons can't be shared, in any format.

Tailscale:

- Your home network always comes first; Tailscale is only used when the PS5 doesn't answer at home.
- Already using the Tailscale app? PS5Upload can use it instead of signing in on its own.
- Pause Tailscale on the PS5 or on this device without signing out, from Settings, Connection, Home, or the console's own page.
- Only devices you add can reach the PS5 over Tailscale.
- Names are your device's name plus "-ps5u"; rename any time. Renew a key without losing the address.
- Its address shows in the console list and on Home; Connection's check runs over Tailscale too; a notice says when a console switches to Tailscale and back. Big uploads over a slow path ask first.
- A guided setup, and "Try Tailscale now" from home.
- Things Tailscale can't carry (waking a resting PS5, sending payloads, some installs) now say so instead of timing out.
- The PS5 goes to sleep and wakes up safely with Tailscale on or paused.

Settings:

- Settings has two tabs: App, and This PS5 with a console picker. Settings that belong to one console (keep awake, rest after uploads, wake for uploads, bring up automatically and its payloads, reconnect after rest, install fallback) are now kept for each console, starting from what you had.

Fixes and smaller changes:

- Mac app: the PS button reaches the PS5 during Remote Play.
- Controller and pairing checks for AI agents; agents can read and change each console's own settings.
- AVA1 1.0.7: safer transfers. A shortcut inside a destination folder now stops the transfer with a clear message instead of writing somewhere else.
- Translations for everything new, in all 21 languages.

## 12.0.0

Tailscale, built in:

- Play your PS5 from anywhere through your own Tailscale network, with no Tailscale app on the PS5 or a VPN router. Sign in once in Settings › Tailscale, then use Connection › "Put this PS5 on Tailscale".
- On Tailscale, the PS5 only answers to Remote Play and PS5Upload, nothing else.
- Settings and the console's Tailscale panel say in plain words when something is wrong: sign-in refused, signed out, server unreachable, or a key that has expired or is about to.

Play Together:

- Play together has its own page, with Start and Invite.
- A friend can play as a profile you pick, such as a guest, so the game uses that profile's saves and trophies and nothing pops up on the TV.
- A friend who reconnects gets the same profile back.
- When an internet friend or phone would play as you, the Allow box says so and asks a second time.
- The phone controller and the watch link now work over the internet too. A phone that reconnects is let back in only with the token it got when you allowed it.
- Third-party controllers (8BitDo and other popular pads) are mapped correctly, and a friend can check their controller and set it up from the invite page.

Convert:

- Save to a server: an image or folder can be written straight to a NAS or server over SMB, NFS, FTP, SFTP or WebDAV.
- Convert can now make PS4 fake packages (.pkg).
- Not yet tried on a PS5.

Payloads:

- Payloads can keep themselves up to date, and stay in step with Payload Manager when you use it.

Agents (MCP):

- A switch in the app decides whether AI agents can only look or can change things too. When agents can only look, they can't see invite or phone-link secrets.

Fixes and smaller changes:

- Remote Play: L2 and R2 are real triggers again. A half pull reached the PS5 as a full press in the app, browsers, phones, the Windows DualSense reader and Android; now the PS5 gets how far you pull.
- Mac app: the controller's PS button reaches the PS5 again during Remote Play. macOS was taking it for its own Games overlay while every other button worked.
- Pairing refused (80108b03): the message now says what to check (the PS5 shows you signed in, Remote Play is on) and points to pairing with the PIN the PS5 shows.
- Tailscale: turning it off or changing its settings just as a connection error came in could hang the helper on the PS5. Fixed.
- Play Together over the internet: when the invite server restarts, friends are told to reconnect instead of being told the room ended, and a friend still joining tries again by itself.
- The invite server uses far less memory per connection, limits how many connections one address can hold, and closes connections that never say who they are.
- Translations: every new string was checked in all 21 languages, and many were corrected.
- Web UI: add files from the device you're browsing on (#730), and Go live works from an iPhone's Safari (#731).
- Saves: saves whose file names Windows can't hold (such as RDR2) now copy and restore (#729).
- Install: a PS5 add-on is no longer taken for the game when the game runs from an image (#724).
- Remote Play waits for a PS5 that is still holding its last session instead of failing (#720).
- The PS5Upload tile on the console's home screen is put back if it's missing, and an old offline copy of the console page can update itself.
- The website lists everything the app does, has a FAQ, and covers Tailscale and playing over the internet.

## 11.6.0

Play Together over the internet:

- Friends no longer need to be on your Wi-Fi. When you invite, choose Internet, and the link works from anywhere: a phone on mobile data, a friend's home. A small server at hub.phantomptr.com only introduces the two sides; the game's picture, sound and controls go straight between you and your friend, never through it.
- The link carries your app's fingerprint, so a friend can only ever connect to you.
- Most home routers work as they are. Where yours allows it, the app opens a port on it for the session (UPnP / NAT-PMP / PCP). Settings › Play Together has the server address and these options.
- Not yet tried from outside a home network: tell us how it goes.

Convert:

- Save to: The PS5, straight. An image is written to the PS5 as it's built, with no copy on this computer and no upload afterwards. A dropped connection or a restart picks up where it stopped, and the image is checked on the PS5 when it's done. For .exfat, .ffpkg and .ffpfs images, and .exfat with zstd packs.
- PS4 updates: pick a PS4 game and its update, and Convert merges them into one image or folder of the game at the update's version. It checks that the update belongs to the game and is newer.
- PS4 add-ons (DLC) with files become a folder of their data. A licence-only add-on says there's nothing to convert.
- A .ffpkg, .ffpfs or .ffpfsc build that stops partway (a crash, the app closed) now goes on from where it stopped, as .exfat already did. Every byte is read back afterwards, and a game that changed in between is built again from the start.

None of the Convert changes have been tried on a PS5 yet.

## 11.5.2

Remote Play on older Macs (#720, #683):

- Picture: the system media player fallback now works inside the app. The app's own security rules blocked it, so it failed and retried in a loop; that's fixed, a player that still fails gives up after three tries with one error, and Settings › Video decoding has a new choice, System media player, to go straight to it.
- Sound: where the system can't decode the PS5's Opus sound (macOS 13 and older Safari), the app now decodes it itself (opus-decoder, WebAssembly), in the app and for Play Together friends in Safari. Not yet confirmed on a macOS 13 Mac.

Play Together (#720):

- Player 1 (a friend on this stream's own controller, playing as your PS5 user) is now a setting, off by default. With it on, the Allow prompt and the player card say so, and the friend's page says they play as your user. Turning the picture back on, restarting Play or a friend rejoining gives the controller back to you at once, moving the friend to their own controller. A phone linked as a controller keeps the seat even while it's idle.
- Clearer steps for friends: they press PS on their own controller and pick Quick Play or their user on the TV; the host does nothing.

iPhone and iPad (#722):

- Full screen hides the status bar (the clock), and brings it back when you leave.
- The Controller/Touchpad switch fades out in full screen and comes back for a moment on a tap on the picture. Settings › Play: "Show the Controller/Touchpad switch in full screen" hides it there altogether.

Also:

- Installing an add-on (DLC) is no longer refused with "move the game out of the scan folder" when its base game runs from a ShadowMount+ image. A package already on the PS5 came with no category, and the check took it for a full game. (#721)
- A build only ever clears its own leftover files (.partial, .lz4spool) before starting.

## 11.5.1

- Keyboard & mouse in Play: a double click in a game no longer switches full screen and drops the mouse; only one started from the free cursor does. Ctrl+R and F5 reach the game instead of being swallowed (the app still never reloads). In a window, Esc gives the mouse back (the browser always does that); the stream now says so and suggests full screen, where a quick Esc goes to the game.
- Accounts: an avatar that is a JPEG named .png shows instead of the placeholder. (#718)

## 11.5.0

Remote Play:

- No sound? The stream now says why after a few seconds: the PS5 is sending none, it sends a format the app can't play, or it arrives and this device plays none of it. The log says which, so a bug report shows it. Both of our consoles send sound normally.
- A device that can't decode the stream's Opus sound now plays it through the system's media player instead of staying silent.
- A device where no video decoder gives a picture now plays the stream through the system's media player instead of ending. This is for older Macs whose Safari can't decode it, and it's untested on such a Mac. (#683)
- Starting again right after a stream ended no longer says to close Remote Play on another device. The PS5 holds Remote Play for up to half a minute after a session ends; the app now says so and starts by itself once it's free. A pairing PIN refused for the same reason (0x80FC0101) says so too.
- No picture from H.264: before falling back to software, the app tries the hardware decoder with the stream in its other form (Annex B), which an older macOS WebKit needed, then the system's media player.
- Streaming over a VPN on cellular: a console reached through a tunnel or another network now streams with smaller packets. The full-size first message was dropped in a WireGuard tunnel on cellular, and the stream never started. (#713)
- iOS refusing to start the sound output (another app or a call holding it) is no longer logged as a crash. (#713)
- Pairing refused, or Remote Play greyed out on the PS5: the message now mentions that a PS5 switched to the sp-int NP environment does this.
- Play as: pair more than one PS5 user on a console and choose which one Remote Play signs in as. Pairing another user adds them instead of replacing the first, and Wake & sign in follows the choice. Pairing a second user from this app's side isn't tried on a console yet.
- For agents: rp_session shows the stream's last second (frames, loss, sound) and how the last session started and ended.

Logs and bug reports:

- One set of log levels for the app, the engine and the PS5 helper: error to trace, for everything or per area (Remote Play, pairing, transfers, installs, Clean-up and more). Settings › Logs sets them; a raised level goes back to Info by itself after the time you choose. Detailed logs is now part of this.
- Bug report: "Record more for 30 minutes" turns on detailed logging while you reproduce a problem, then you send the report.
- Bug reports now include the real system version (macOS, Windows, Linux, Android), the computer model, which video and sound formats this device can decode, the last several Remote Play sessions with what the player tried, and the console's loaded payloads. Logs are capped in size, and what was cut is listed.
- The Remote Play pairing PIN no longer reaches logs or bug reports.
- For agents and scripts: GET/PUT /api/logs/level and GET /api/logs/recent, and the MCP tools logs_level_get, logs_level_set and logs_recent.

Files and transfers:

- Extracting a big archive on the console no longer fails after 60 seconds while it carries on. Long copies, moves, deletes and extracts follow the work to the end. (#712)
- Clean-up: Stop always ends a run, and a helper that stops answering ends the wait for the PS5 instead of hanging. (#714)
- Writing into a game that runs from a disk image no longer says "0 bytes are safely allocatable" when the image is nearly full but has room.
- Phones: the first file's menu in a folder of files no longer covers its own Download button.
- Files: game images and folders show a small format tag (exFAT, FFPFSC, FFPFS, UFS2, PKG, Folder).
- FTP: a folder whose name has square brackets, like [PS5], lists its files. Some servers read the brackets as a pattern and listed nothing.
- Update notice: Details shows the release notes, fetched from GitHub when the update check has none.

Saves:

- Backups made before a reset, a crash or a new account ID restore from the list onto the current user. They used to fail as another user's save, and backups of users no longer on the console now show too.
- Load a save file accepts the app's own backup zip.
- Changing the backup folder keeps earlier backups listed and restorable.

Workshop and Convert:

- zstd packs into a folder: Convert writes a packed game as a plain folder too, from an image, a package or a game folder, and reads every file back through the packs.
- The zstd pack runtime (ampr-emu-ng) follows its newest release, checked against the SHA-256 GitHub publishes for it, so its fixes reach packed games without waiting for us. It falls back to the tested 0.3.2 when that can't be checked, and Convert can be set to always use 0.3.2. The game's job says which went in.
- A .pkg dropped onto Workshop is taken; several go into the queue. (#716)
- A queued game keeps the AMPR emulator choice it was added with.
- PS4 packages: a package whose image has an empty folder that the container fills (Resident Evil 2) no longer fails its read-back check. A real PS4 game converted this way was installed by ShadowMount+ and ran to its title screen.
- The PS4 or PS5 platform of a game folder without a usual title ID is read from its eboot.bin.

PS5Upload Minion and Payload Manager:

- Settings › PS5Upload Minion: "Keep Minion off on consoles I add" turns it off once on each new console. (#715)
- Payload Manager: "Load the PS5Upload helper at boot" stores the helper there and loads it after your other payloads, so Minion works with no PC. Each connect updates the stored copy and keeps the previous one; if the new one doesn't come up after a restart, the previous one goes back. (#715)

## 11.4.0

Games and formats:

- New: zstd asset packs in Convert, smaller than LZ4 and for any plain image (.ffpkg, .exfat, .ffpfs), with levels 1, 5 and 19. They're written straight into the image with no temporary copy, and the image gets ampr-emu-ng as its emulator. A game already in LZ4 packs can switch to zstd, or back, without its original files. Tried on a PS5: a 29.9 GB game became 15.9 GB and reached its main menu.
- New: PS4 fake packages open in Convert and become a game image or a folder, with no key file needed. Only packages with the usual all-zero passcode; updates and add-ons aren't covered, and a PS4 game can't become a PS5 package.
- PS4 games: an image or folder now gets the sce_sys/param.json ShadowMount+ reads. Without it a game has been reported to mount and then refuse to start (NP-103270-3). ShadowMount+ installed a test image of ours, but no real PS4 game has been started from one yet.
- Games that read through AMPR and have no emulator: Convert now adds one to a plain image, because some such games won't start without it. It's on by default, with a switch and a choice of ampr_emu or ampr-emu-ng. A new Add the AMPR emulator button does it for a game you already have: in the folder, or as a ShadowMount+ backport folder for an image on the PS5, .ffpfsc included.
- A plain .exfat build goes on after a crash or a killed engine, instead of starting over. Every byte is read back afterwards. Other image formats still start over.
- Convert says beforehand how many plain executables will be fake-signed, and where an LZ4-packed image belongs.

Files and ShadowMount+:

- ShadowMount+ panel: Scan now picks up a new image without deleting the game from the home screen, and gives games that failed to mount another try.
- Files: Rename from title offers names from a game's title, title ID, version and format, with your own format too. A name too long for ShadowMount+ to mount is flagged, with a shortened one offered, and a typed one asks first.
- Files: Hide from ShadowMount+ renames with a dot in front, so it uses another copy of the game, and Show puts it back.

Servers:

- New: NFS exports (NFSv3), to read games from and write to. Tested against rclone's server, not yet a NAS or Linux server.
- WebDAV: Digest sign-in, and a NAS's self-signed certificate over HTTPS can be accepted on first use, as with FTPS.
- FTPS: implicit TLS on port 990.

Also:

- Automation: the engine's queue takes conversions (image_build, package_build, folder_build), so convert-then-send can run unattended.
- A stored helper in Payload Manager named with its version now follows the new version, so the slot stops showing the old one.
- Crop to 21:9 now says what it cuts: the top and bottom of any game not made for ultrawide screens. (#675)
- Phones: banners no longer run under a side column of system icons, as on a folded iPhone Duo, which hid Stop. (#675)

Parts of this follow findings and code from Alembic and PS5 Dump Forge.

## 11.3.0

- New: Backup & Restore (Console section). Choose what to keep on your computer: saves, payload settings, screenshots and clips, homebrew and other folders in /data, each with its size. It says what it leaves out and why: installed games, because copying them back doesn't install them, and the console's own system files. (#707)
- Restoring after a reset: settings and folders go straight back. A save goes into that user's own save of the game, so start each game once and save; any that aren't ready are listed, and running the restore again is safe. Saves only open on the PS5 that made them. (#707)
- New guide, "If your PS5 won't start": the Safe Mode options in the order to try them, which ones erase your data, how to set up the USB drive, and why reinstalling from Sony's file can end a jailbreak. (#707)

- Saves: restoring a backup made before a reset no longer stops at "this backup is another user's save". Restore from a zip now puts it into the save you picked, the way Restore to another user does, and works with no automatic backup folder set: the save it replaces is kept next to the backup. Start the game once as that user first.
- Saves: a failed restore or copy no longer shows under "Couldn't list saves".
- Saves: Copy to › Another console, for PS5 saves and the Switch, PS2 and PS1 emulators' saves. Pick the console, then the user or folder there. The save there is backed up first and put back if anything fails, and it won't run while the game is running on either console. Not for PS4-format saves yet. (#709)
- Sources: an FTP server's listing no longer hides files with a date the app couldn't read, such as a month in another language, and the log now says if a line still can't be read.
- Remote Play pairing: a failed Pair now clears the PIN it asked the PS5 for, a PS5 that hangs up without answering gets tried again, and the app asks in the way other clients do before falling back to how it asked before. This may not be enough for everyone hitting "closed the connection". (#704)

## 11.2.9

- iPhone Duo: with the phone open and sideways, the stream now uses the whole height it can. Large system insets at the top and bottom cut the picture to a band across the middle, losing the top and bottom of the game. (#675)
- iPhone Duo: when folded, the tabs move into the empty column under the system icons, which gives the page its height back. (#675)
- iPhone and iPad app: during a stream the app asks iOS to send the controller's PS button to the console instead of opening the Games overlay. iOS only agrees if your controller's Home button setting lets the app decide. The menu in full screen also has a PS button now, which always works. (#675)

## 11.2.8

- Convert: a game whose executables are plain unsigned ELFs now gets them fake-signed in the package, image or game folder you make, because the console won't start a plain ELF. Your source isn't changed. A game folder sent as it is stays as it is.
- Convert: more packages can be read. Patches and updates, and packages built with PSVIETHOA FPKG Builder, were refused when they used smaller blocks, byte shuffling (PFS v3) or a different layout mark.

## 11.2.7

- iPhone and iPad app: full screen no longer asks iOS for its own web full screen. That put Apple's X on top of L2, and opening the keyboard from the Touchpad made the screen jump. (#675)
- Phones and tablets: the on-screen controller's parts no longer sit on each other. The Controller/Touchpad switch overlapped L2 and R2 on most phones, and on a folded iPhone Duo or a short screen the sticks ran into the D-pad and the face buttons. (#675)
- iPhone Duo: dialogs and Notifications stay clear of the column of system icons, so their buttons can be reached. In full screen the picture stays centered and uses the full width, and with a controller connected it sits in the middle when held upright. (#675)
- Convert: `.exfat` and `.ffpkg` names are kept short enough to mount. A long folder name used to build fine and then fail to mount.
- Convert: an LZ4-packed game keeps its `ampr_emu.index` when made into a package or a plain image. Replacing it dropped the files inside the packs.
- Convert: making a game folder from an image also replaces a stale `ampr_emu.index`, as images and packages already did.
- Convert: an `.exfat` with a decomposed file name, usually from a Mac, is refused with a message instead of building a game that can't find its files.
- Packages build and verify a little faster: the CRC check is about five times quicker.

## 11.2.6

- Dependency updates, including a much newer SMB client (0.39) and audio library (cpal 0.18). Browsing, reading, uploading, renaming and deleting on a network share were checked against a real Samba server.
- DualSense haptics keep playing through a small audio glitch. The new audio library reports glitches as errors, and those no longer stop the rumble.
- Thanks & Support: two more names on the list. Thank you!

## 11.2.5

- Hardware: Read sensors works while a game runs. It used to wait 30 seconds and bring back only the temperatures, because the measured CPU clock doesn't answer during a game. Now the fan, GPU and core clocks come back in about 2 seconds, then almost at once, and only the measured clock waits until the game is closed.
- Play Together: with Picture on this device off, the first friend uses the stream's own controller, so there's room for 3 friends beside your DualSense on the TV. If you turn the picture back on, they keep that controller until they leave. (#687)
- iPhone: built with Xcode 27.1, so the app should fill the iPhone Duo's screen, folded and unfolded, and change layout without restarting. (#675)
- Phones: the top bar is no longer cut off on a screen with no space above it, and stays clear of the status bar when held sideways.

## 11.2.4

- Play: when a computer can't show any picture from a stream, the app no longer repeats "could not decode the picture" forever. It switches to H.264 and asks you to press Start again, then tries software decoding, and only then stops and says so. It came up on an older Intel Mac. (#683)
- Workshop: making a game image reads a block again before calling it damaged, so one bad read from a shaky drive or network share doesn't end hours of work. A block that stays bad still stops it, since the source really is damaged. (#685)
- Send Payload is greyed out on Home and says the PS5 is in rest mode, instead of "Ready", since nothing can be sent until it wakes. (#681)
- Remote Play pairing: a reply the app can't read now says so in plain words and what to try, instead of "no header/body break". (#649)
- Play Together: friends see a tiny delay reading in the corner while the buttons are hidden. (#649)

## 11.2.3

- Play Together: a friend's picture no longer freezes about 10 seconds after joining. It hit friends on plain `http` links (LAN and Tailscale) until they reloaded. The Watch party on phones gets the same fix. (#649)
- Play Together: on a phone, the buttons no longer sit on top of the console's "Who's using this controller?" menu. A small note at the top says what to do instead. (#649)
- Play Together: **Block PS & Create for friends** is now on by default, so a friend can't quit your game or start a console update by accident. They can still press PS once to pick a user, and you can turn it off. (#649)
- Play Together: playing on your TV leaves room for 2 friends, and the panel and FAQ now say why: a PS5 takes 4 controllers, and the stream's user holds one. (#649)
- Helper: sending it through Payload Manager 0.6.3 no longer fails with HTTP 500 when an earlier copy is stored there. Storing a payload by hand after you confirm replacing it works too. (#679)

## 11.2.2

- macOS: automatic updates and Install and restart work again. Since 11.1.0 they failed with "could not open the .dmg", because the download showed a license agreement that the updater couldn't accept. This version installs by itself from 11.1.0 or newer once it's offered.
- Updates: when an update doesn't install, the box now says to quit PS5Upload before replacing the app by hand and has a Quit button. Closing the window can leave the app running, which is why your system said it was still open.

## 11.2.1

- Queue: when rest mode or a lost connection interrupts a queue you started, the whole queue now carries on when the console is back. It used to run only the interrupted row, and the rest waited for you to press Start.
- Queue: a file on an SMB share that fails to close no longer stops the next file from opening.
- Remote Play: if this device can't decode the stream's sound, the stream now says so, instead of playing nothing with no explanation.

## 11.2.0

- New **MCP & API** page in the sidebar. Claude Code, Codex and OpenCode get one-click Add, Update and Remove, plus the commands to copy. Gemini CLI, Cursor, Claude Desktop and curl have setup to copy. It lists all 128 agent tools with search, and every API route with a curl line, and two API calls can be run right there. OpenCode has no remove command, so its card says what to delete.
- Agents stay up to date by themselves: when the app updates, new tools appear the next time you start a session in your agent. If the engine's address changes, the app tells you when it starts and Update fixes it in one click.

## 11.1.0

- Agents can now drive PS5Upload: the engine has an MCP server at `/mcp`, and `ps5upload-engine mcp` connects clients that only speak stdio. It covers files, uploads, installs, games, saves, cheats, payloads, power, hardware and Remote Play, and can call any route of the engine's API. It answers to this computer only, and `PS5UPLOAD_MCP_READ_ONLY=1` makes it read-only.
- Engine API: a route that changes something on a console now answers `400` without `addr`, instead of acting on the default console: transfers, `/api/link/download`, app launch, file op cancel, peripherals, opening a save, cheats and Remote Play writes. Scripts must name the console. Test routes such as `POST /api/ps5/cleanup` need `PS5UPLOAD_ENGINE_DEBUG=1`.
- Engine API: the engine now has its own queue for each console. `GET/POST /api/queue` and `POST /api/queue/{id}/pause|resume|remove|move` run uploads, downloads and installs in order, every client sees the same line, and it survives a restart. An item that was running when the engine stopped comes back as interrupted and only runs again if you ask. `/api/events` carries `queue` events, and agents get `queue_list`, `queue_add`, `queue_pause`, `queue_resume`, `queue_remove`, `queue_move` and `queue_wait`.
- Queue: the app's queue and the engine's queue take turns on a console. If a script or agent is using a PS5 through the engine's queue, the app's next row says so and carries on by itself after.
- Engine API: `GET /api/openapi.json` describes every route in OpenAPI 3.1, generated from the code, and CI fails when a route isn't in it. [API.md](API.md) covers who it answers, errors, long calls, events and what it can't do.
- Agents: [MCP.md](MCP.md) has the setup for Claude Code, Claude Desktop, Cursor, Codex, Gemini CLI and the Inspector, read-only mode and the tools to keep on "ask".
- Agents: new MCP tools for Play Together, Go live, health checks and repairs, and making sure the helper runs. `api_describe` gives an agent any route's fields before it calls it, and the API and MCP guides are readable as resources.
- Remote Play: a new switch, Picture on this device. Off, this computer or phone stops decoding and showing the stream and plays no sound, while friends and Go live keep getting it. One click brings the picture back without restarting. It's on the stream's bar, in the Stream and Play Together panels and in Settings. (#670, #649)
- Play Together: you can play on your TV with the console's DualSense and use the app only to invite friends. Turn the picture off and pick a different PS5 user on the DualSense; the panel and the FAQ explain the two users step. (#649)
- Activity: what you start on the PS5's own page (PS5Upload Minion) now shows in the app on your PC or phone: its name, progress and speed, marked "Started on the PS5", with Cancel, and how it ended. NAS copies started on the PS5 are included. A copy you started from the app still has one row. Needs the helper from this version. (#658)
- PS5 page: a long NAS copy no longer drops off Tasks the moment it finishes. It stays listed for 15 minutes from when it ended. (#658)
- Remote Play: pairing refused with 80108b03 now says the real next step: turn on Enable Remote Play on the console (or run the offline sign-in and restart when it is greyed out). The app also tries again by itself with a fresh PIN first.
- Touchpad mode no longer freezes the page on the first drag. A fractional movement looped for ever, on a phone and on the phone link's Touchpad tab.
- Save replay works: the sound frame's index went to the decoder with the packet, which failed the save or recorded noise. H.264 clips also save on the Linux app.
- Remote Play: starting from rest no longer leaves Keyboard & mouse blocked with "Update the PS5 helper". It says the helper isn't back yet and comes on by itself.
- Remote Play: a device that vanishes mid-press (out of Wi-Fi range, a laptop lid, a phone asleep) lets go of its buttons within seconds, not minutes.
- Remote Play: Stop during a wake or the handshake now ends it, instead of carrying on for a minute and holding the console's slot. Start right after doesn't join the dying session.
- Remote Play: the 4-hour limit on a session is gone.
- Remote Play: when the console ends the stream, its reason is shown, and a stream that ended while the page was away says so. The picture no longer just disappears.
- Remote Play: Start right after a stop waits for the PS5 with a countdown and Cancel, instead of an error that asks you to count. Another device using the console has its own message.
- Remote Play: Start on a sleeping console shows "Getting ready…" at once.
- Remote Play: a lost discovery packet on Wi-Fi no longer reads as "the PS5 does not answer".
- Remote Play: the passcode the PS5 asks for, and friends or phones asking to join, now show on any screen and in picture in picture, with a notification. Before, a start could wait three minutes with nothing to act on.
- Remote Play: Switch to 720p and Go live's Restart Play no longer end Play Together. Stop on the banner and in picture in picture ask first while friends are in. A paused Hush stays paused through a restart, and packages dropped on the stream wait for it.
- Remote Play: a failed "Play on the stream" stops spinning and says why. Reloading the app closes a leftover picture-in-picture window. Web UI over plain http now says what's wrong rather than telling a Chrome user to use Chrome.
- Remote Play: a controller's vibration falls back to the browser's pad when the app's own reader can't reach the motors, and Settings says when nothing can. Pad states from a long wake are no longer replayed as stale presses, and held input comes back after a reconnect.
- Controllers: pads whose d-pad is a single axis (generic USB pads, arcade sticks) now play and map correctly in Chrome and Firefox.
- Linux: the .deb and .rpm install a udev rule for the DualSense, so touchpad, motion and adaptive triggers work; with the AppImage, Settings says so and the FAQ has the line to add.
- Play setup: a failed read no longer says "Do the steps above first" or closes the PIN form while you type.
- Play Together: guests get the right message when the same place opens in another tab, when the PS5 loses their controller, when their place is gone, or when the host didn't answer (not "didn't let you in"). A guest on a flaky link keeps their place instead of hitting the connect limit. A slow guest no longer makes the console send keyframes for everyone, and the host's panel shows who can't keep up. A guest's picture comes back after a decoder failure.
- Play Together: in the app, a friend's game no longer takes the keyboard on other screens, a banner says you're in it with Leave, and on /join Shift+Tab reaches Leave.
- Phone controller: the page is in the phone's language. It reconnects after a Wi-Fi blip, lets go when the screen goes off, and a phone the host disconnected is told so and stays out until the link closes. Phone names show in the host's language.
- Phone and friend pages: pinch zoom works again, and older Android WebViews and Safari 14 get the same layout fixes as the app.
- Go live: the tick next to a site and Twitch's "Test without going public" switch work again (they failed with HTTP 422, so a Twitch site could never go public).
- Go live: Stop shows "Stopping…", and stop-then-start works. Going live with several sites and one wrong key no longer cuts the good sites five times. If a broadcast fails you get a notification on any screen, and the banner shows Live.
- Go live: a damaged sites file no longer disables it until a restart, and the panel names the file. A replaced key file no longer wipes saved stream keys. Custom servers with a token in the URL work.
- Go live: the Docker image says it needs its own ffmpeg instead of offering a download that can't run. Certificate problems have their own message, old ffmpeg versions are removed, and every error is in your language.
- Remote Play and Go live API: errors for disk and unsupported systems are no longer 400, and AUTOMATION.md documents the Go live routes and codes.
- **Install:** after one stalled or stopped install, later installs are no longer refused as "busy" until a reboot.
- **Install:** a download paused on the PS5, or a lost reply, no longer makes the PS5 throw away what it downloaded.
- **Install:** the app asks before an install replaces an installed game, or re-applies an update the game already has. Nobody there means no.
- **Install:** "Installed" now means it was seen on a drive. An update the PS5 ignored no longer reads as verified, and a package stays until an install is confirmed.
- **Install:** a PS4 update without its base game, and a game with a live ShadowMount+ image, are refused on every route with their own reason.
- **Install:** the failure says what really failed: another install, a missing base game, the app's engine, or the PS5. Only a real network code blames the firewall.
- **Install:** Stop is no longer shown as a failure, and a Stop ends the install job at every step.
- **Install:** whether a package fits is judged on the roomiest drive, on every route, and you can choose to install anyway.
- **Install:** a queue of installs waits for the PS5 to be ready on every route, not only one.
- **Install:** PS5 updates and DLC installed through the app no longer read "Install" forever.
- **Install:** packages with long names, Chinese names for example, install from the PS5's own storage.
- **Install:** restarting the app during an install says the PS5 may still be installing, instead of "no such job".
- **Upload & install:** a reconnect no longer re-runs a failed install or starts the whole queue, and Stop, Cancel, Clear and a page reload treat a running install as an install.
- **Upload & install:** an install that fails no longer re-uploads the package. Retry installs the copy already on the PS5.
- **Upload:** cancelling or removing a row deletes the part it left on the PS5. An 80 GB cancelled package no longer stays as "Other".
- **Upload:** after you delete a half-copied folder and press Retry, the files are sent again instead of the row saying done with files missing.
- **Upload:** a row looking too big for the drive is a warning, not a block, and the parts of one archive can share a folder.
- **Upload:** a missing source, a file too big for FAT32 or a NAS name problem stops with its reason, instead of re-sending the helper three times.
- **Upload:** hashing and skipping no longer say "Nothing has moved", and finished rows show why a game did not reach the home screen.
- **Upload:** Resume on a NAS folder resumes, and Override says what it does: same names are replaced, other files stay.
- **Upload:** a queued NAS archive still works after the app restarts, and a window reload no longer loses a running upload.
- **Files:** a single file or folder resumes instead of starting over, and a multi-file copy says which files it could not read.
- **Archives:** an unpack can be stopped, survives a failed status read, and non-Latin archive names keep their folder.
- **Android:** installing packages from a .zip or .7z works. Only .rar needs the desktop app.
- **Helper:** replacing it checks the loader first, so a closed loader no longer leaves the console with no helper. Payload Manager is used when the loader is closed.
- **Helper:** starting a queue no longer replaces a newer helper, one waiting to be paired, or one other devices are using.
- **Setup:** the wizard's first Check click works, a current helper is left alone, it downloads the newest kstuff instead of reusing an old copy, and Cancel then Run no longer sends twice.
- **Connection:** Check on a connected console stays connected, rest mode and a missing loader say so, and an address can be pasted as ip:port or a URL.
- **Connection:** typing a new address on a console that has answered asks whether it moved or is another PS5, so wake and Remote Play keys are not moved by a typo.
- **Web UI:** no developer error on Find PS5s, and no false "cannot send the helper".
- **Translations:** Home, Connection, install rows, the queue and Tasks show install messages in your language.
- Files: editing a game that runs from an image no longer says "no space" with 0 bytes allocatable. An attached image keeps no working margin now, and a file too big for its spare room gets a message that says why and what to do.
- Space refusals: an upload refused for lack of room now reads in your language, with its figures.
- Install: consoles added by name (ps5.local, a DNS name) can stream-install. Every range request used to be refused, and the install then blamed the firewall.
- Docker: a container published on another port can stream-install with the new PS5UPLOAD_PKG_HOST_PORT setting.
- Install: Stop now works at every step, at once. It used to do nothing for minutes during the daemon call and the version check, and a retry was refused as busy.
- Install: a large update that is still writing is no longer called failed after 4 minutes. It waits longer the bigger it is, then says to check the PS5 and keeps the package. A link the PS5 fetches by itself says the same instead of "installed".
- Install from a link: if the file behind the link changes during a download, the job now stops and says so, instead of mixing two files into one package. A server answering the wrong range is no longer taken at its word.
- Web UI and Docker: packages uploaded from a browser and copies from a saved server now wait in the engine's data folder, not in the temp folder. PS5UPLOAD_STAGING_DIR moves them. An upload that cannot fit is refused before its bytes arrive.
- Upload: excluding a folder whose name also occurs above the source (data, Games) no longer shows "N bytes of 0" and an empty file list.
- Zip: an archive with two entries for one file is refused when you review it, instead of failing after Start.
- RAR: an archive that does not give its file sizes now shows that it is being read first, can be stopped during that time, and counts those files in its progress.
- Download from a link: names in Japanese, Korean, Chinese, Cyrillic and other scripts are kept. Parts of a set still find each other, and a second package no longer reads as already downloaded.
- Download from a link: a file too big for the folder is refused at once, with the sizes, instead of filling the disk.
- Download: a name Windows cannot hold (CON, a:b, a trailing dot) is refused with a message at the top level too, instead of being written somewhere else.
- Download as .zip: over the API, an existing archive is no longer overwritten unless the request says replace. The app's own save dialog still asks.
- Copy install link: two quick clicks give one link instead of "an install is already running".
- Resumed zip, 7z and RAR uploads report the real number of files sent and skipped.
- API: a second install on a busy console is now a 409. /api/jobs lists installs next to transfers, and /api/jobs/{id} and its cancel take either id. Pausing a job that cannot pause says so.
- Engine: links on a network-open engine no longer reach the engine's own machine or link-local addresses, at any redirect hop. PS5UPLOAD_ALLOW_LOCAL_LINKS=1 opts out.
- Engine: a damaged zip that claims a huge central directory is refused, instead of risking the whole engine.
- Engine: slow disk work (old upload sweep, stat of a hung network mount, building a bug report) no longer stalls every console's requests.
- Install from a link: a file that changes during the install now ends the job with its own message at once, instead of reading as a stall.
- Saves: Restore from a .zip, Restore from USB and Restore all from USB now work like Restore…: they refuse a shared-save file, another console's or user's backup and a running game, copy the save first, and put it back if the restore fails. Before, a wrong zip or a dropped network could leave you with no save.
- Saves: restoring a backup no longer deletes that backup or a neighbour through "Versions to keep". The copy taken before a restore shows as "Before a restore".
- Saves: Close & write back no longer writes over a restore or over what the game saved meanwhile. A save can't be opened while its game runs, and if the save changed, your edits are kept in a .unsaved copy.
- Saves: backups taken before a copy or a shared save say so in the list.
- Saves: with only a backup server set, a failed restore now puts the save back, and Copy and Load a save file work.
- Saves: a shared save over 1 GB now works, and no longer takes its whole size in memory in the engine.
- Games: deleting the last game on a console, or ejecting the only drive with games, now clears it from the list.
- Games: Delete and Move are off while the game runs. A registered or mounted game is taken off the console first, and a moved folder game gets its home-screen tile back at the new place.
- Games: the grid follows what changes while it is open: a scan the engine finished by itself, and an install that ended.
- Games: the list no longer jumps back to the top every 10 seconds while a game runs.
- Make it smaller now says what it does: the image is made on this computer and the copy on the PS5 stays until you delete it. It no longer changes what Workshop opens with next time.
- Workshop: a queued .rar with a password can be built. The queue keeps the password in memory only, and a refused one asks for it on its row.
- Workshop: Add games from a folder takes a multi-part .rar as one game.
- Workshop: LZ4 with a remembered Compress no longer fails every queued image, and the queue row says what will be made.
- Workshop: a reload or a second window now finds a running build again, with its progress, Pause and Cancel. The unpack folder goes when the build ends, page or no page.
- Workshop: an uncompressed image build checks for room before it starts. A compressed one warns if the drive looks short.
- Workshop: a server copy left by a closed app (.ps5upload-source) is now cleaned up.
- Workshop: Cancel says Cancelled, not failed, and "Cancel and stop the queue" holds the games behind it.
- Workshop: the "Stored" compression choice is remembered.
- Workshop: the result card and bottom bar name the game being made in a queue, not the one under ①.
- Workshop: Compress to .ffpfsc now uses the level you chose and adds (2) to a name that is taken, like Make compressed image.
- Workshop: an archive holding a .ffpfs, .ufs2 or .pkg is accepted. An archive no longer shows a "Check a game" hint it can't meet, and after unpacking you are told if a package would not play on your firmware.
- Workshop: a folder named like Some.Game.2024 can be made into an image from the queue.
- Workshop: the level tiles say that Fast, Balanced and Smallest make the same game and only Stored skips compression.
- Cheats: switches follow a game starting or closing without Refresh, and "for your version" is read again after a patch.
- Clean up: Remove keeps running when you leave the screen. Come back and you see its progress, Stop and what was skipped or failed.
- Temperatures: Home and the Play tab keep the last reading when a read fails, show when it was taken, and say why when reads fail or are paused, instead of spinning for ever.
- Eject: a USB drive can't be ejected while an upload, file operation or install runs on that PS5, and a forced eject is refused while a game runs. Extended storage rows say to use the PS5's Settings. The FAQ explains it.
- Payloads: Send, the catalogue, the hub, playlists and sign-in wait for the loader, refuse during an install, and sending the helper asks first when something is using it.
- Health: Fix for leftovers deletes only the files you were shown, and is refused while a transfer or install runs. The report reads in your language, apart from the network checks.
- Several clients on one engine: opening a game page in another browser no longer wipes what the others know about their consoles, and a second client no longer removes a console from automatic save backups.
- Mesh Drive: Review the deletes lists the files before you confirm.
- Play Together: friends see who is hosting nearby, and a typed short code joins again.
- ShadowMount+ hand-off: a failed read no longer replaces your manual list with one line, and two hand-offs at once both stay on the list.
- Upload: a folder or file already on the PS5 is always noticed, also past the first 256 items, so nothing is overwritten without asking.
- Library: folders that could not be read no longer make games disappear; the list says when it may be incomplete.
- Automatic updates wait while you are in Remote Play, Play Together or Go live, and an app left running now finds new versions.
- Remote Play: "Switch to 720p" and Go live's restart now last for that session; your settings stay as you set them.
- Upload: after a failed mount, Retry repeats only the mount instead of sending the whole game again.
- Files: Cancel now ends the wait before a retry straight away.
- Save backups: the console list reaches the engine once it is up, without needing a change to your consoles.
- Dump swap: when the console cannot answer, the swap no longer says the dump is back or forgets what it still has to do.
- Saves: Restore from USB no longer reports "no backup" when the USB could not be read.
- Convert, Saves, link downloads and clean-up: a brief hiccup reading a job's status no longer shows the job as failed while it carries on.
- Collection: scans and copy checks keep updating after a failed read, instead of staying on "running".
- Queue: stopping an install that did not stop keeps its row and says so, instead of showing "Stopped."
- Queue: Restart waits for the old transfer to end instead of failing as "still stopping".
- Web UI: Start all right after a reload no longer freezes the tab, a second tab's progress moves, and Open Tasks works behind a sub-path.
- Web UI: PS5 upload notifications now appear on the console.
- Web UI: plain-text errors from the engine or a proxy are shown instead of a bare status code.
- Install Package: "skip certificate check" now also applies to the desktop app's link check.
- Cheats: a refused delete or engine switch now shows as an error.
- Saves: the free-space check before a restore uses the space that can really be used.
- Launch: if the running game could not be read, starting another game no longer closes both.
- Screens no longer spin forever when the engine stops answering; they say what happened.
- Settings backups and exports no longer contain Remote Play pairing and Wake keys. Restoring keeps the keys this device already has.
- Notifications, Tasks, queue messages and toasts are now translated in every language.
- Long uploads write less to storage, and settings.json is only written when something changed.
- Languages: Games, Save Data, Upload, Files, Kernel log, Backport, Health and Activity no longer show English results, task names and tooltips in other languages.
- Languages: the app picks the closest language on first launch (Hong Kong and Taiwan Chinese, Portuguese from Portugal), and retries once if a language file does not load.
- Languages: dates, numbers, durations and "time ago" follow the app's language instead of the system's, and the Saves folder count no longer shows an English "s".
- Keyboard: the upload "already exists" dialog, the file preview and the Game details, Move and Mount dialogs close with Escape and keep focus inside. Escape in a folder picker no longer closes the dialog behind it.
- Keyboard: tables can be sorted and rows opened from the keyboard, and focus returns to the button after a menu or the notifications panel closes.
- Screen readers: console and engine status is read out, and form fields that had no name now have one.
- Home: a tile that is not ready shows the reason on screen, so it can be read on a phone too.
- Top bar: Reload page asks first when a stream or task is running.
- Backport: asks before closing a running game, because unsaved progress is lost.
- Games: Remove from home screen now asks first, and Hide from home screen no longer does: it can be undone from the same menu.
- Errors: more screens show a plain sentence instead of an engine code.
- Macros: removing a macro no longer moves "Press a key" to a different row.
- Minion, Files: Replace no longer deletes what is there first. The new copy is made beside the old one, the two swap, and only then is the old one deleted. If the copy fails or you stop it, the old one stays as it was. It needs room for both until the end; when there is none the page says so. This works on network shares too.
- Minion, Files: Stop now cancels the copy, move or delete that is running, also for a single item. It used to be offered only for several items and only ended the batch before the next one.
- Minion: a call that gets no answer now ends in a message and a retry after a while, instead of "Loading…" for ever. Status, Games, Processes and Cheats no longer pile up reads on a slow helper, so what you press is not left waiting behind them.
- Minion, Cheats: the card only mentions □ where it has been confirmed to work on the console.
- Minion: after ○ on a confirm you are back on the button that asked, and a sheet no longer opens with focus on a button you cannot press, which used to eat your first ✕.
- Minion: dates and counts in Games, Saves and Files follow the page's language, not the console's.
- Minion: covers that cannot be read no longer hold on to memory for as long as the page is open.
- Minion and the app in Arabic and Persian: gaps, side borders, text alignment, menus and search icons now mirror with the layout.
- Collection: a split package (`Game_0.pkg`, `Game_1.pkg`, or `Game.pkg`, `Game.pkg.0`) is one copy now. It no longer shows as a duplicate of itself, and Move to Trash takes all its parts together.
- Collection: a folder that holds a `.rar` no longer hides everything else in it, and Move to Trash no longer takes the whole folder with the `.rar`.
- Collection: a folder that cannot be read during a scan (a dropped connection, a sleeping drive) keeps its games and is named on the page, instead of its games vanishing.
- Collection: stopping a scan early no longer empties the library.
- Collection: fewer requests to the title sites. A game they do not know is asked about once a day, and a site that is down is left alone for an hour.
- Collection: scans list each folder once and write the index only when something changed.
- Organizer: the preview shows progress and can be cancelled, and only one runs at a time.
- Organizer: packages that only look like parts (`Bloodborne_1.pkg`, `Bloodborne_2.pkg`) keep their own names, and a split package moves as one, all of it or none of it.
- Organizer: a run whose undo log cannot be read now shows in Earlier runs instead of vanishing.
- Mesh Drive: while a console is away, syncing through a linked console no longer brings back files you deleted or turns your edits into conflict copies. Anything it replaces there goes to the drive's trash.
- Mesh Drive: settling a conflict no longer lets go of the lock a running sync still needs. It says the drive is busy instead.
- Mesh Drive: "Delete everywhere" acts right away, and is not lost if the console goes away partway.
- Mesh Drive: Pause, Leave and Delete drive now stop a running sync, and a long first sync no longer holds up drives on other consoles.
- Mesh Drive: status messages now appear in your language.
- Mesh Drive: one unreadable file or folder no longer fails the whole sync. It is left out and listed, and is never taken as deleted.
- Mesh Drive: changing a drive's password says which linked consoles did not answer. They get the new password on the next sync between the consoles.
- Mesh Drive: a folder that is too broad is called that when refused, and a refused new drive leaves no folders or marker files behind.
- Mesh Drive: syncing now waits for every install this app runs on the console, not only those from the upload queue.
- Android: restoring settings from a file and importing a playlist work again. Choosing a folder on the Backport page now opens the app's picker on both phone apps.
- Android 7 to 10: the file picker now asks for the storage permission, so uploads from these phones can read your files.
- Android: turning a controller off mid-game brings the on-screen controller back, and its last buttons no longer stay held on the PS5. Two controllers no longer merge into one.
- Android: a controller's stick moves no longer release D-pad or trigger keys on pads that report them as keys.
- Android: ○ and PS on a controller no longer also act as Android's Back and Home during a stream.
- Remote Play on phones: the screen stays on for Play Together guests, the phone controller and watch pages, and when the stream moves to the small player.
- Android: haptics and rumble work in the app.
- Android: a text field low on a page is no longer hidden behind the keyboard. The page makes room for it, and the tab bar steps aside while you type.
- Android: the Back button closes an open dialog, picker or sheet first, instead of changing the page behind it. At the first page the app moves to the background and keeps running.
- Phones: Back in a friend's full screen returns to the normal view, and the phone controller asks for a second Back before it leaves.
- Android updates: a refused install now shows why in the update bar, with the download page next to it, and the text wraps so it can be read on a phone. Update messages appear in your language.
- Android updates: pressing Install during a transfer now warns that the update will stop it.
- iPhone updates: the update bar says to install the new .ipa with your sideloading app.
- Phones: Settings explains why there is no Engine URL, and an old remote address saved by an earlier version is ignored.
- Phones: the engine problem card no longer talks about a computer or offers a Restart button that can't work. It says to close and reopen the app.
- Phones: bug reports now include the engine's log and any crash message, also from when the app was in the background.
- iPhone and iPad: a failed connection now points to the app's Local Network switch in iOS Settings, not to macOS.
- iPhone: the app listens again if iOS closed its connection to the built-in engine while the app was in the background.
- iPhone: copies iOS makes when you pick a file from the Files sheet are removed after the upload and at the next start. The FAQ explains the extra space they need.
- iPhone: .rar now says it isn't supported on phones, instead of asking for a password and then saying "not installed".
- iPhone: the app no longer offers or asks for the camera; point the Camera app at a Play Together code instead.
- Android: a crash of the app's web view no longer closes the whole app or stops a running transfer.
- Android: settings and consoles now come back after a reinstall through Android's backup. Keys and saved passwords stay on the device.
- Tablets and phones held sideways: the app keeps clear of the notch, the status bar and a side navigation bar. The status bar is hidden on a phone held sideways.
- Android: a transfer that makes no progress for a while keeps its wake lock, and the background service comes back if Android refused it.
- Android: Picture in picture closes by itself when the stream ends.
- Android: backups and exports work in a work profile or on a second user.
- Saves: the phone browser no longer says backups go to the phone's Download folder.
- FAQ: why Play Protect warns about the APK, and how to check a file is really from this project.
- Desktop: Engine URL now works with any port and with https. A remote engine on another port no longer half works.
- Crash safety: the app's panic guards are back on. An error in one engine task on a phone no longer takes the whole app down, and a tray failure on Linux no longer closes the app.
- Updates: a slow connection can now finish the download. There is no time limit on the whole download any more, and a download that was cut off carries on where it stopped, also after you restart the app.
- Updates: the desktop download shows a progress bar with its size, and you can cancel it.
- Updates: a GitHub rate limit now says so and when to try again, instead of "HTTP 403". Update errors appear in your language.
- Engine: two versions of PS5Upload on one computer no longer stop each other's engine. The app also never stops a program it does not own, such as a Docker engine on the same port: it moves to a free port.
- Engine: errors when the engine cannot start appear in your language, with the likely causes for your system.
- Settings: changing the engine address while this computer's engine runs now tells you where it is running, and Restart engine moves it there. A restart no longer loses a change made a moment before.
- Reset all data on a phone now also deletes saved PS5s, pairings and the engine's identity. The app closes to finish the reset.
- Game metadata repair no longer overwrites your own icon or sound when the PS5 does not answer the folder listing in time.
- Exports: saving over an existing file no longer loses it if the disk is full or the write fails. A crash-report zip that fails leaves nothing behind.
- Screenshots: a damaged capture that the decoder cannot finish is stopped after a minute instead of holding up the app.
- Linux: keeping the computer awake no longer leaves one background process behind per transfer or Remote Play session.
- Linux and Windows: looking for a newly plugged-in controller no longer keeps reopening every input device.
- Bug reports cover about five times as much engine history, so a problem from this morning is still there this evening.
- Connection: the tool list now names etaHEN on its own port, and port 2323 as a Telnet shell, in your language.
- Linux: the app no longer pauses for a moment when a transfer starts or ends while an update waits. Windows, macOS and Linux: dragging a file out and opening Settings no longer stall the window on a big clean-up or a large Downloads folder.
- The in-app file browser opens very large folders a page at a time.
- "Show files" now opens the folder itself instead of showing it in its parent.
- Payloads: what each payload does now appears in your language in the Catalog and the USB wizard.
- USB wizard: USB SSDs and hard drives now show on Windows. Network shares and read-only volumes no longer appear on macOS and Linux, and a Linux stick named like your user shows again.
- Files: moving a file onto a name that already exists on the same drive no longer replaces it without asking. It is refused unless you pressed Replace, and a Replace on a folder now merges on one drive as it already did across drives.
- Shares on the PS5: a share typed with folders after it (Media/Games/PS5, or a pasted \\nas\Media\Games) now connects. The first name is the share and the rest goes in the start folder, and the "no share of that name" message says so.
- Backport: the library scan now reads libraries bigger than 2 MiB whole. Sets it stored cut short are removed, so a backport can no longer install a cut library and leave the game dying at load. Scan again to get them back whole.
- Backport: a finished library scan can be read again for ten minutes, so a second tab or a retry no longer says "no such scan".
- Save backups: "Back up now" while a game runs now checks every file of a big save before keeping the copy, and "Use a shared save" clears all the old files first, not only the first 256.
- Save backups: automatic backups keep running after an unexpected error in one pass, and they wait for installs and console file jobs instead of slowing them down.
- Settings backups: the keys that wake a PS5 and sign in to it are now stored encrypted. Only this computer gets them back. Another device reaching a Docker engine gets the backup without them, and a restore keeps the keys that device already has. A PS5's own copy holds only its own keys.
- Network servers: a WebDAV upload no longer fails after two minutes, and a WebDAV server typed as nas:5006 or a pasted https://nas:5006/dav address now connects.
- Network servers: an FTP or SFTP upload to a server that stops answering now fails instead of hanging, and Cancel stops it at once. SFTP reads on a slow link no longer fail after 30 seconds.
- Network servers: copying a folder from a server starts at once with a job you can cancel, instead of waiting for the whole folder to be listed. Errors on transfers now say what to check.
- Network servers: saved passwords are no longer lost when the key file can't be read for a moment, and a damaged connections file no longer breaks saved servers until a restart. Test on an edited connection keeps the saved password when only the capitals or spaces in the host changed.
- Temperatures: when one sensor fails or stalls, Read sensors now shows the temperatures it did read and says the other sensors did not answer.
- Fix permissions, register, uninstall and launch no longer report a timeout at 60 seconds while the console finishes the job. The folder preview no longer shows a timeout error, and an upload you start no longer waits for it.
- Health scan no longer disturbs an install that is starting.
- Disk usage: one count per PS5 at a time, so a second tab or a retry no longer slows the console. A second count for the same folder joins the first.
- API: requests that change a console must now name it with addr. They used to fall back to the default console, which could act on the wrong PS5. Test-only routes are off in normal runs.
- Self-hosted web UI: pages load faster after the first visit, a page never shows an old version after an engine update, and a missing file now answers 404.
- Payloads: the Catalog now works in the web UI and in Docker. It downloads and sends payloads through the engine.
- Payloads: a slow connection can finish a download now. There is no time limit while data keeps arriving, and you can cancel a download.
- Payloads: two downloads of the same payload at once could cache a broken file. They now take turns.
- Payloads: a download can no longer be redirected to a plain http address or a device on your network.
- Payloads: one bad line in your added repos no longer wipes the whole list.
- Payloads: www.github.com links work when adding a repo, the same repo in another case is not added twice, and adding a repo that is already in the catalogue no longer makes a second card.
- Payloads: an added repo can name a checksum file, and a download that doesn't match it is refused.
- USB payload stick: payloads from added repos are written to the stick. They used to be left out without a word.
- USB payload stick: a full or failing drive keeps what it had, and payloads you unticked are removed from the stick.
- Game icons: repairing a title's icon no longer overwrites your own files when the console is slow to answer.
- Connection: the tool strip checks etaHEN on its own port and shows port 2323 as a telnet shell.
- Web UI: Find PS5s and the tool strip work in a browser, and ShadowMount+ can be sent from the games page.
- Files: a folder deep in a long path now lists all its files and folders. Past a certain length they used to vanish with no error.
- Installs: an install call stuck inside the PS5 no longer blocks every later install until a reboot. The install helper restarts itself after 16 minutes.
- Extract on the console: if the helper dies just after an extraction starts, the archive password is now removed from the console the next time it starts.
- Sensors: "Read sensors" can no longer take the helper down on a console where one of the newer readings misbehaves. That reading just comes back empty.
- Sensors: temperatures no longer queue behind a slow reading, so the page answers with the last values. Bug reports now say why a reading failed while a game runs.
- Sensors: the CPU and GPU clocks no longer turn off for the whole session after one busy moment during a game.
- Helper: after rest mode with a game open, the helper now gets its rights back, so cheats and other features that need them keep working without sending the helper again.
- Helper: opening a save can no longer end the helper if another connection drops at that moment.
- Play time: moving the console clock back during a game no longer saves an impossible total. A total already broken this way is cleared.
- Backup: only the newest five snapshots of each name are kept, as the screen says, and a folder with a strange name no longer breaks the list.
- Cheats: a game no longer shows one of its cheats' names as its own. Accented names read correctly.
- Cheats: a game with hundreds of cheats on now shows them as on in the list too.
- Fans: a bad fan request is now refused. It used to set the fan to 65 °C and save that.
- Minion: idle connections on your network can no longer stop the console page from answering.
- Accounts: a user who is signed in can no longer be deleted. Sign them out on the PS5 first.
- Accounts: a crash or power cut can no longer leave an empty sign-in file or sign-in backup, and a damaged backup is no longer put back in part.
- API: `GET|PUT /api/consoles` lists the consoles the app shows, on every platform; the desktop and mobile apps mirror their list to their own engine. Remote Play keys are stored encrypted and never shown. Routes that take `addr` or `host` also take a console's id or name.
- API: `GET|PATCH /api/settings` reads and changes the app's upload, install and convert settings by name, with types and defaults. The apps pick up a change within a minute.
- Remote Play can run with no app open: `POST /api/ps5/rp/start`, `stop`, `settings`, `passcode`, `keyboard` and `mic`. Pairing keeps the keys in the engine, so `start` needs only the console.
- A Remote Play frame request works with no app page attached: the picture comes from the stream through the ffmpeg Go live uses. Without ffmpeg, the error says how to install it.
- API: the console's keyboard and mouse work over plain HTTP: `PUT /api/ps5/vinput` and `POST /api/ps5/vinput/report`.
- Self-hosted engines can open the automation routes to their allowed addresses with `PS5UPLOAD_ALLOW_AUTOMATION=1`. Off by default.
- Wake and Wake & sign in use the keys the engine stored when a request sends none.
- Web UI: an open tab no longer erases your console list when the engine's data is lost or recreated, on that browser or on your other devices. Both lists are kept and saved back.
- Web UI: a console list change that could not be saved is tried again and survives a reload. Restoring a settings backup brings your consoles back.
- Web UI: `PS5_ADDR` is listed for the first browser, so the console is not typed in twice.
- Web UI: one published Docker image now runs below a path. Set `PS5UPLOAD_BASE_URL=/ps5/`; a value that is not a path is ignored with a warning.
- Web UI behind a proxy: phone and friend links name the address people can actually reach (scheme, name and port), Remote Play's sockets are documented, and links opened from another site open. `PS5UPLOAD_TRUSTED_PROXY` makes the allowlist and limits see the real client.
- Security: a web page can no longer reach the engine by pointing its own domain at it. Public names need `PS5UPLOAD_ALLOW_HOST`, and the refusal says so.
- Play Together: the app can join a host reached by name or over https, and a link it refuses says why. Copy link works on plain http.
- Web UI: uploading a file from this device shows its percent and has a Cancel, in Files and Install too, and the server deletes its copy when the upload is done.
- Web UI: a single file re-added after a failed upload resumes, and "Upload complete" appears on the TV.
- Web UI: the page loads about four times smaller on each visit, and `/join` and `/pad` drop the desktop app's styles. Reloads no longer re-download what has not changed.
- Devices: what another device shows ends when the work does, even with no window open, and an upload with its tab closed still shows.
- Docker: `docker logs` no longer grows by a line per request, and the container stops within 8 seconds.
- Log tab: warnings stay for hours instead of about two minutes. A slow engine no longer repeats lines.
- Files: folders of tens of thousands of entries open and scroll without freezing. Sorting a big folder is 20 times faster.
- Upload queue: long batches no longer slow the app down on every progress tick.
- Uploads run faster with Files uploads, copies and installs: background checks now wait for them too.
- Remote Play: no GPU work for a picture nobody can see, while the window is hidden or on another screen.
- Collection: the grid loads small covers, which scroll faster and use far less memory.
- Idle use: the app no longer rewrites settings every few seconds, the helper no longer rewrites play time when nothing changed, and an idle engine asks the console for less.
- Settings: the Engine URL field takes a bare address such as `192.168.1.10`, and clicking in and out of it no longer points the app at the wrong port.
- Phone apps: Remote Play's per-packet encryption runs about four times faster.
- Self-hosted behind a path (`PS5UPLOAD_BASE_URL`): phone controller and Play Together links now work. They pointed at the root and were refused.
- Reverse proxy: a blocked browser request now says which Origin and Host did not match and that the Host header needs forwarding.
- Engine API: every failed `/api/*` call now answers JSON with `error` and `code`, including malformed requests, unknown routes and refused callers.
- Engine API: a drive action the console refuses (eject, disc power, beep, light) and a folder that cannot be read are now real errors, not a success with `ok: false`.
- Engine API: `addr`, `host` and `console` now all name the console on every route.
- Engine API: add `Prefer: respond-async` to any POST and it answers at once with an `op_id`. `GET /api/ops` lists running calls, jobs and installs in one place, and `POST /api/ops/{id}/cancel` stops them where the route can.
- Engine API: `/api/events` now numbers its events, replays what a reconnecting client missed, says when it cannot (`resync`), and also carries `journal`, `install` and `op` events.
- Engine API: `/api/jobs` and `/api/event-journal` take `limit` and `since_seq`.
- Self-hosted without a data directory: shared settings now report that they could not be saved instead of saying "saved" and losing them on restart.
- Starting a second engine by accident no longer touches the running engine's data or log.
- **Workshop:** while a game is being made, What to make and Options stay open and set the next game you add, so a game folder can be queued behind a build that makes a folder. (#669)
- **Workshop:** a game waiting in the queue can have every choice changed: output folder, next to its source, compression, language, image format and level, verification and what happens after. (#669)
- **Workshop:** "Read the folder back" now moves as a big file is read, instead of looking stuck until the file ends, and the status bar no longer shows a speed such as "1.12 B/s". (#669)
- **Remote Play on Linux:** the DualSense d-pad works, and L2 and R2 no longer move the sticks, in the AppImage, the .zip and on Ubuntu 24.04. The app now reads the controller itself there, in Play and Play Together, and keeps its rumble. (#668)
- **Windows:** if the app has to close on start, it now says why in a message box and saves a report in `.ps5upload\crash-reports` that the bug report zip picks up. A problem with WebView2 tells you to repair it, and shows the error. (#672)
- **Windows:** one USB or Bluetooth device that reports something odd can no longer close the app at launch; controllers read through the app may stop on that PC, and everything else works. (#672)
- **Workshop:** an image you upload goes to the drive set under Volumes › Use for packages, on the console it is going to. You can pick the drive and folder before it runs, on a game in the queue too, and you see the real path and the free space. Send to PS5 on a game page and sending from your Collection follow the same drive. (#673)
- **Remote Play:** turbo goes up to 30 presses a second again. Above 10, only games running fast see every press. (#671)
- **FAQ:** what to do when your PC goes silent as you plug in a DualSense on Windows. (#671, #655)
- **FAQ search finds names with underscores.** The help link on Stream & install errors searched for `PS5UPLOAD_PKG_HOST_IP` and opened "No matches"; it now opens the answer.
- **FAQ answers read properly in the app.** Commands stay on their own lines, step numbers keep counting across a code block, and links to files in the project open on GitHub.
- **FAQ corrected against the app:** buttons and menu paths that moved, how updates work now, Linux packages that install on Debian 13, moving saves between users and consoles, and where app settings are kept. New answers for Hush, DualSense effects, HDR, typing into the PS5's keyboard, and save backups to a NAS.
- **Feather: how to add the source.** The FAQ gives the steps: Sources, +, paste the address into Source URL, press Save. A raw GitHub link can't work, and Import only reads the clipboard.
- **iPhone source at the website's address.** `https://ps5upload.phantomptr.com/altstore.json` serves it, and the website has Add to Feather and Add to AltStore buttons.
- **AltStore no longer warns on every install from the source.** The source lists the permissions the app asks for.
- **An iOS build that fails no longer cuts off source users.** A release without one keeps listing the last good version, and earlier versions stay listed.
- **Play on a plain http:// page says why it can't play.** It used to tell people on a current Chrome to get a current browser. Open it over https, on the engine's computer as localhost, or use an app.
- **Website offers the stable release first.** It names a newer pre-release beside it, instead of giving first-time visitors a build still being tested.
- **Website offers the right download.** iPads no longer get a Mac app, ARM Linux and Windows get ARM builds, Fedora gets the .rpm, and a Mac whose chip the browser can't tell gets both choices.
- **The website's Docker command pastes as it is,** with the games folder included.
- **The licence is the real GPL-3.0 text,** and every release carries it. It was a stub.
- **iPhone: a .rar shows a clear message** instead of an internal error.
- **About and What's new.** About lists Play, Play Together, Go live, Minion and Mesh Drive. What's new shows the newest 20 versions, with Show older versions for the rest.
- **The FAQ tab says when it is showing English,** and Copy a link says whether it worked.
- **Security policy and the reverse-proxy guide corrected.** SECURITY.md describes who can connect by default. The nginx example now has what WebSockets need, so Play, phone controllers, watching and Play Together work through it.
- Remote Play: after pressing Got it on the "your keyboard & mouse control the PS5" card, keys keep reaching the PS5.
- Windows setup script: `make payload` works after it, because it now installs the SQLite sources and the portable prospero-nid.
- Release files: `latest.json` and `altstore.json` now carry a build attestation too, so `gh attestation verify` works on them.
- Translations: dozens of messages that still said the old thing in other languages now match the English, for example the download cancel button, RAR and install errors, and moving games between drives.
- Translations: fixed garbled text in Indonesian (SMP status), Arabic (Upload), Hindi (stopping a bulk action) and Japanese (a new playlist's name).
- Translations: Remote Play now has its proper name in Russian, and the website no longer shows English words like "sideload" and "Pre-release" in other languages.
- Website: download sizes follow the page's language, such as 1,2 Go in French.
- The queue waits while a task is running on the console itself, such as a Minion copy, and says so. A finished item shows its final figures.
- Go live reports "live" with older ffmpeg builds set through `PS5UPLOAD_FFMPEG` too, instead of staying on "starting" while streaming.
- The helper now refuses file reads of its own key files (its AVA1 identity and the keys of saved network shares) under `/user/data` as well as `/data`. `stat` and `list-dir` still show their names and sizes, and the console's shell can still read them.
- A stopped copy or Replace leaves a `.ava-part` folder, and possibly an empty destination. Repeating the job finishes or clears them; otherwise delete them by hand. Removing a running upload from the queue leaves its part the same way.
- Engine answers that can hold a key are no longer kept in a browser's cache, and logs and journal events keep passwords, tokens and keys out.
- Remote Play pairing error 80108b03: a greyed-out Enable Remote Play on the console usually means that PS5 user's account isn't activated, and the message now says so and points to Accounts › Users.
- Docker, going back to 11.0.8: that version reads the console list without its keys, so each browser's Play and Wake need pairing again. Upgrading again brings the keys back, or pair again.

## 11.0.8

- **A friend's buttons hide right away on a phone.** When a friend joins, the TV asks who's
  using their controller; until someone picked a user, the card with the buttons stayed in the
  middle of a phone's screen with no way to hide it. It now shows the ask once, and **Hide** (or
  press and hold) puts it away at once.
- **Full screen is easy to reach for a friend on a phone.** Joining inside the app on a phone,
  the game's buttons crowded the small picture. They now sit in a bar under it, with a big
  **Full screen** button, sound and **Leave**, and turning the phone sideways goes full screen,
  as the host's player does.
- **Friends' PS button works by default.** A friend's PS and Create buttons (and holding PS)
  now reach the PS5 like the host's. To stop a stray press pulling everyone out of the game,
  turn on **Block PS & Create for friends** in the Play Together panel.

## 11.0.7

- **NAS connections with Chinese (or Japanese, Korean…) names work again (For #663).** Since
  11.0.2, a NAS whose share or server name started with three or more letters of such a
  script failed to connect: the code that tidies up pasted addresses cut the name in the middle
  of a letter. Names in any script go through again.

## 11.0.6

- **Go live works on macOS.** Going live to YouTube, Twitch, Kick or Facebook from a Mac said
  "Can't reach the site's server" every time: the streaming helper (ffmpeg) couldn't find the
  Mac's trusted certificates, so every secure (`rtmps://`) connection failed. It now uses the
  system's own. Linux systems that keep their certificates elsewhere (Fedora, openSUSE) are
  covered too; Windows was not affected.
- **Go live no longer says "Trying again in 0 s"** while it is already trying: it says
  Connecting….

## 11.0.5

- **Better translations in every language.** Every string added since 10.4 was re-read in all
  20 languages and 216 were fixed: wrong words (Run, Host, Connected), mainland terms in
  Traditional Chinese, labels that were sentences, and English left in a few places.
- **The FAQ covers Play Together from a friend's side**: what they see and press, what happens
  when the host stops or a connection drops, the "Open in the PS5Upload app?" question, and
  Detailed logs. The bug report answer matches today's page.
- **A new website** at ps5upload.phantomptr.com: a Play Together section, a how-to for playing
  with a friend, and fresh screenshots in all 21 languages.

## 11.0.4

- **Friends hear the game.** A friend's sound in Play Together (and on the watch page) never
  played right: the player fed each sound frame's 2-byte number to the decoder as if it were
  sound, so browsers either stopped with a decode error or played noise. Fixed, and checked
  against a PS5 for a minute at a time in Chrome and Safari's engine with no gaps. Also:
  - Safari's way of naming the sound's format is now asked first, so iPhones no longer say
    "No sound in this browser" when they can play it (For #657).
  - Sound never doubles up, keeps its delay short, comes back after a decode hiccup, and
    starts again after a phone call or switching tabs.
  - The host's engine sends friends' sound ahead of their picture, so a busy connection
    delays the picture rather than dropping the sound.
  - Friends get a **Mute** button, remembered for the next game.
- **Host stops, friends know at once.** When the host stops Play (Stop, the banner or the
  mini player), Play Together ends with it and friends see that straight away, instead of a
  60-second wait for a host who isn't coming back. If the host's stream drops by itself,
  friends still wait for it to come back, and the waiting screen now has **Leave**.
- **Full screen on phones: buttons only when you want them.** On a phone or tablet the
  buttons over a friend's game start hidden and no longer pop up on every tap. **Press and
  hold** the picture (away from the controller) to show them; hold again or tap **Hide** to
  put them away. A hint says so the first time.

## 11.0.3

- **Invites open straight into the game.** Opening a Play Together invite on a phone with the app
  closed could land on the last screen used with nothing filled in. The app now picks the invite
  up however it was opened, and asks only for your name (the last one used is filled in): one tap
  on **Join**.
- **True full screen for friends.** A friend's Leave and Full screen buttons no longer cover the
  on-screen controller. In full screen (and on the browser page) they hide after 3 seconds; tap the
  picture away from the controller, move the mouse, press Esc or the controller's menu button to
  bring them back. Leave is always one tap away.
- **Scan QR no longer covers the link** you paste in Join a friend.
- **Updates wait for every transfer (For #660).** An update downloading in the background waited
  for the upload queue only; it now also waits while any upload, copy, install or backup runs in
  Activity.

## 11.0.2

- **No more green picture on some Linux PCs (For #656).** On some Linux PCs, the Linux app's fast
  way of handing the picture to the graphics card came back empty, which shows as solid green. The
  app now notices and switches to drawing frames the slower way that always worked.
- **Sound for friends on iPhone (For #657).** A friend playing from an iPhone's browser could get no
  sound: the sound kept skipping ahead to catch up and never played. It now catches up gently, the
  first tap anywhere in the game starts it, and if a browser can't play it at all the page says so.
- **"New link" makes a new link (For #657).** Play Together's **New link** handed back the same
  link. It now makes a fresh one (the old one stops working), says so if it fails, and an invite
  that runs out while the panel is open is replaced by itself.
- **Friends can play with the keyboard (For #654).** A friend who joins from a browser with no
  controller can play with the keyboard, using the same keys as Remote Play (WASD moves, arrows
  for the D-pad, Enter ✕, Backspace ○, Q □, E △, Tab Options). Escape still leaves full screen.
- **Turbo works (For #655).** Turbo buttons, and a controller's own turbo, could reach the PS5 as
  one long press: a release and the next press arrived together. Releases are now held as long as
  presses, and turbo goes up to 10 presses a second, the most the console takes.
- **Linux: the picture fills its box again after minimizing (For #652).** Bringing the window back
  could leave black bars on the right and bottom; the picture is now laid out again.
- **NAS addresses typed any way work.** An SMB connection whose Share was typed with folders
  (`Media/Games`), or with a whole address pasted into Server or Share (`\\nas\Media\Games`,
  `smb://nas/Media`), is split into server, share and start folder for you. A share that doesn't
  exist is now named in the error, with what to type instead.
- **NAS copies in Activity can be cancelled**, and PS5Upload Minion on the PS5 lists its NAS
  copies under Tasks (For #658).

## 11.0.1

- **Friends away from home can play together, over Tailscale.** While the Tailscale app is
  connected on the computer that plays, Play Together's invite and the phone controller / watch
  panel offer **This network | Tailscale** above the QR code; the Tailscale link reaches your
  computer from anywhere your friend's Tailscale does (sign them in to your tailnet, or share just
  this computer with them). No PS5 payload needed. See the FAQ.
- **WireGuard and other VPNs too.** The invite and phone controller panels also list the computer's
  VPN addresses (a WireGuard server on it, say), so a friend on that VPN gets a link that works.
- **Links open in the PS5Upload app.** A Play Together invite, a phone controller link or a watch
  link opened in a browser first asks **Open in the PS5Upload app?**, the way Slack and Zoom links
  do: the app opens with the invite filled in (Play › Join a friend) or as that computer's
  controller, or you carry on in the browser, and can have it remember. Works on Windows, macOS,
  Linux, Android and iOS (`ps5upload://` links).
- **A friend's frozen picture comes back by itself (For #648).** A guest whose connection hiccuped
  could be left on a still picture until they reloaded the page: their player skipped to the next
  keyframe but had no way to ask for one. It now asks (at most once a second), and the host's
  engine passes the request to the PS5.
- **Scan QR asks for the camera.** Join a friend's **Scan QR** on Android said "The camera didn't
  open": the app never asked for the camera. It asks now, and if the camera is turned off it says
  so with **Try again** and **Open settings**.
- **Hush 1.1.0's hold mode works with Play (For #651).** Play no longer warns "Hush is on" while
  Hush isn't holding the video encoder, and no longer turns game recording back on by pausing
  Hush: in hold mode it waits for Hush to let go (a few seconds after a game starts). A patch Hush
  left behind is named, with what clears it.
- **Pairing says what to check (For #642).** When the PS5 doesn't answer pairing, the message now
  names the two usual causes: Remote Play is off on the PS5, or the PIN didn't come from the PS5's
  own Link Device screen (PINs from other tools don't work).
- **Detailed logs.** A new switch in the Logs tab records much more about Remote Play's start
  (the console's replies, each step's timing, retries) and Play Together (each guest's join,
  resume and keyframe requests), for the hard cases like a console that keeps refusing. It turns
  itself off after 24 hours, and never records keys, codes, tokens or passwords.
- **Bug reports cover every feature.** A report now says what Remote Play, Play Together, phone
  controllers and watch parties, Go live, saved connections, Hush, the cheats engine and
  `ps5upload://` links were doing (counts and states only), whether Detailed logs were on, and
  how the last Remote Play start ended. It also no longer copies the Remote Play wake keys kept in
  the mesh's console list, or the token part of links saved in settings.
- **No more "1e+218h left".** During a long step that moves no bytes (a conversion's hashing pass),
  the status bar's speed faded towards zero and showed nonsense like "2.2e-211 B/s · 1.4e+218h
  left". A job that isn't moving bytes now shows no speed, and no time left over 30 days.
- **"No space" on a game's disk image says why.** Changing files of a game run from an image
  (.exfat, .ffpfs, .ffpkg) was refused with "only 0 bytes are safely allocatable" and nothing
  more. The message now says the image is exactly as big as the game and how to change its files.
- **A NAS share typed with its folders works on the PS5's Shared Folders too.** Typing the share
  as `Media/Games/PS5` (or pasting `\\nas\Media\Games`), as other PS5 tools take it, was refused as
  "not a share name". The share is now the first name and the folders become the start folder,
  as the app's own SMB sources already did.
- The desktop app's declared minimum Rust version is now the one its code needs (1.87), so the
  build's lints match.

## 11.0.0

- **Play Together: friends play your PS5 as Player 2, 3 and 4 (For #641).** While you play, the
  new people button on the Play bar (or **⋯ › Play Together** on a phone) opens a panel with three
  steps: share the invite (a QR code, the link with Copy, your phone's Share sheet, or a short code
  like K7M-2QX), allow your friend when their name pops up over the picture, and on the TV they
  press PS and pick **Quick Play** (or their own user). Each friend gets their own controller on
  the PS5, a separate player, plus your picture and sound. Up to three friends. Each has a card
  with what they're doing (asking, picking a user on the TV, playing, reconnecting with a
  countdown, left), their delay in colour, and a Remove button; if a friend's delay is high, the
  panel suggests a lower Play quality. The phone controller and watch features are one click away
  in the same panel. On the PS5's home screen only you drive the menus; in games, friends play.
- **Your friend needs no app.** The link opens a page in any browser, in their own language: they
  type a name, wait for your yes, and play with a controller connected to their device or with the
  on-screen controls on a phone. The picture stays within about 150 ms of the console, rumble
  plays on their controller, and a "You are Player 2" chip shows the light-bar colour.
- **Join a friend from the app.** Play now has two choices: **Play my PS5** and **Join a friend**.
  Paste a link, type the short code, scan the QR code (where the device's camera can), or pick a
  friend from **Playing nearby**: other PS5Upload apps on your network that have Play Together
  open. In the app the picture uses the lower-delay decoder, and full screen turns a phone
  sideways with the on-screen controls.
- **A friend's Wi-Fi blip doesn't cost them their spot.** If a friend's connection drops, their
  controller lets go of everything within half a second (no runaway sticks or buttons) and their
  player waits for them for a minute: they come back as the same player, still signed in on the
  TV, without asking again. If you stop playing, friends see "The host stopped playing" and can
  come back if you start again within a minute. A friend's button tap shorter than a network
  round trip still reaches the game as a press and a release.
- **Friends can't open the PS5's menus by default.** Once a friend is in, their PS and Create
  buttons are switched off so a stray press doesn't pull everyone out of the game. They keep PS
  for the first minute to answer "Who's using this controller?", and you can turn blocking off.
- **One stream at a time, and it always asks.** Joining a friend while you play your own PS5,
  starting Play while you're in a friend's game, joining a second friend, or stopping Play while
  friends are playing each asks first.
- **Safe to open to your network.** Only the join page and its connection are reachable from
  other devices. Joining with a code always needs your Allow, repeated wrong codes are slowed
  down, and a friend can only send their controller. With an older helper on the PS5, the panel
  says "Update the helper to play together" with the button to send the new one.
- **Playing with someone who isn't home?** Both of you join the same Tailscale network, then share
  the link.
- **Stream your PS5 to YouTube, Twitch, Kick or Facebook, straight from Play (For #635).** A new
  **Stream** button on the Play bar (the one with the red dot) opens **Go live**: add a site,
  paste its stream key (each site's form says where to find it), and press Go live. Several
  sites at once work too, and **Custom** takes any RTMP, RTMPS or SRT server. The picture is
  sent exactly as the PS5 made it, so it costs this computer almost nothing; only the sound is
  converted (sites don't take the PS5's Opus sound), by ffmpeg, which is downloaded the first
  time (30 to 90 MB) and checked against a fixed fingerprint before it is ever run. While live,
  a **LIVE** badge on the picture shows the time and bitrate. If the connection drops, it
  reconnects by itself (after 2, 4, 8, 15, then every 30 seconds) while you keep playing; if one
  of several sites fails, the others keep going. A refused key, a site that's unreachable, or a
  video format the site doesn't take each get a plain explanation. Stream keys are kept
  encrypted on the engine's computer and only their last four characters are ever shown. Desktop
  apps and the web UI; not in the phone apps yet.
- **Each site's limits are checked before you go live.** Twitch, Kick and Facebook take H.264
  only and cap the bitrate (about 6, 8 and 9 Mbps); when Play sends HEVC or more than a site
  takes, the panel says so and offers to restart Play in H.264 at the right bitrate. Twitch has
  a **Test without going public** switch (on by default) to try it first.
- **Stream with OBS instead.** The Stream panel's **OBS** tab gives a link to the live stream on
  this computer, with the four steps to add it in OBS as a Media Source, for your own scenes and
  overlays. The stream starts at a keyframe and has one every 2 seconds (the interval streaming
  sites ask for), and damaged frames after a network loss are held back until the picture is
  clean again. Scripts can read it too: `GET /api/ps5/rp/live.ts` (see AUTOMATION.md).
- **Play › Settings › Picture › Bitrate.** Choose the video bitrate the PS5 streams at (Auto is
  15 Mbps at 1080p, as before): lower it for a busy network, or for a streaming site's limit.
- **Uploads keep their speed after a hiccup, and resumed uploads are no longer slow.** When the
  upload tried one more connection and it didn't help, closing that connection was counted as a
  failure, which closed another, and so on: one try could take an upload down to a single
  connection and small pieces, and on Wi-Fi it stayed there. Measured on a shared 12 MB/s link, a
  fresh upload went from 9.4 to 12.1 MB/s and a resumed one from 8.0 to 11.5 MB/s. (AVA1 1.0.6.)
- **A resumed upload shows what was already on the PS5,** and its time left counts only what's
  still to send.
- **A DualSense works in the Windows app even when Windows' web view doesn't see it (For
  #643).** Some players' Bluetooth DualSense showed as working in Windows but never reached
  Play ("No controller seen yet"). The app now reads a DualSense itself, over USB or Bluetooth,
  whenever the web view sees no controller, and shows it under Controllers. A controller the web
  view does see is used as before, never twice.
- **Remote Play on Windows no longer stops with "os error 997" (For #643).** Some network
  drivers (VPNs, firewalls, capture tools) report a receive as "still under way"; the stream took
  that as the end. It now just reads again.
- **Add files on iPhone and iPad opens the Files sheet (For #644).** Pick from iCloud Drive, On
  My iPhone, your downloads or any other app's folder, not only PS5Upload's own folder. Folders
  are still picked with the app's own browser.
- **Thanks & Support, in the sidebar under Bug Report.** A thank-you to everyone who has
  supported PS5Upload: a wall of names, most support first (no amounts shown or kept), with the
  anonymous ones counted. And the ways to support it: Ko-fi (card or PayPal), or Bitcoin,
  Ethereum, Solana or XRP straight to my wallet, each with its QR code, a Copy button and the one
  network to send it on. In the apps, the web UI, on the website and in the README. Home's heart
  button opens it.
- **Send an archive as it is, without unpacking it.** A .zip, .7z or .rar dropped on Upload was
  always unpacked onto the PS5, which broke anything that wanted the archive itself, such as a
  jailbreak update. The archive card now asks what should happen to it: unpack it into a folder,
  unpack it straight into the destination, or **Send the archive as it is**, which shows where the
  file lands. The app picks for you from what the archive holds: a game or packages are unpacked
  as before, anything else (payloads, a jailbreak update, saves) is sent as it is, and when it
  can't tell, nothing is picked and Upload waits for your choice. With several sources, each
  archive in the list has its own Unpack / Send as it is choice. (For #645.)
- **A self-hosted engine chosen in Settings stays chosen.** On a computer pointed at an engine on
  a NAS or in Docker (Settings › Engine URL), the app's own engine starting up could take some of
  the app back to itself. It no longer does.


## 10.7.6

- **Saved cheats and patches are applied the moment a game starts (For #627).** Some patches only
  work if they are in place before the game reads the setting they change, which it does once in
  its first seconds: Red Dead Redemption 2's "Unlock FPS" patch is one. The helper used to look
  for a running game every 3 seconds, so it wrote such a patch 3 to 9 seconds in: it read back as
  applied and did nothing. Now the helper hears the game start and, for its first minute, tries
  the cheats still waiting for the game's code every few milliseconds, so they land as soon as the
  code is there. With the engine on and no game running, it also looks for a game every half
  second, in case it missed a start.
- **A cheat that landed late says so.** When a saved cheat was applied more than about 3 seconds
  after the game started, or after a start the helper didn't see (it was sent while the game was
  already running, or the engine was turned on mid-game), the line under its switch says "Applied
  N s after the game started — if it has no effect, restart the game with it on." In the apps and
  on Minion's Cheats page.
- **Timings in the helper's log**, for a bug report: when the game started, when its eboot.bin
  loaded, each cheat's waits, and "applied 180 ms after launch (code ready at 150 ms)".
- **A PS4 game's DLC is no longer listed as a second copy of the game.** For #638. Some DLC
  packages, mostly the small ones that only unlock something already in the game, have no
  data of their own, and the library did not recognise that kind of package, so it counted it
  as the game itself and marked the game as a duplicate. These are now recognised as DLC, a
  package's own "this is DLC" note is believed even when its header says otherwise, and two
  items only count as the same game stored twice when they are the same release (the same
  content ID): a game and its DLC, or two DLCs, never are. Libraries are re-read once, so
  games marked as duplicates by mistake are cleared on the next scan.
- **Remote Play keeps showing while you use other screens, and over other apps on Android (For
  #637).** Leave Play while a stream runs and the picture stays in a small mini player in a
  corner of the app, on the desktop, phone and tablet apps and in the browser: drag it to any
  corner (remembered), tap it to go back, mute it, or hide it with ×. The controller and keyboard
  still play only while Play is in front, so they work the app's menus elsewhere. In the Android
  app, going to the home screen while you play shrinks the stream into Android's
  picture-in-picture window, which floats over other apps with its sound; tap it to come back.
  Both can be turned off in Play › Settings › Session.
- **Remote Play sound the browser held back starts on the next click or key.** A session that
  did not start right after a click (a launch that first woke the console or started the game)
  could play no sound at all, the stats reading "sound 0 ms": the browser holds sound back
  until you click. Now any click or key in the app starts it, also when the browser stops it
  later, and the picture shows a **Turn on sound** button meanwhile.

## 10.7.5

- **Remote Play sound no longer turns to static after the app has been open a long time.** In
  the desktop and phone apps the game's sound was played 10 ms at a time from the app's page
  itself (its sound player could not load under the apps' security settings), so anything that
  kept the page busy broke it up into crackles, and restarting PS5Upload only helped for a
  while. The sound now plays from its own buffer, decoded in the background, and stays clean
  while the page is busy.
- **Each Remote Play session gives back its graphics memory when it ends.** Every session kept
  its picture's graphics context (and its sound player) until PS5Upload was restarted, so an app
  left open through many sessions held more and more of them.
- **Smoother sound when the PS5 and this computer keep slightly different time.** Instead of
  skipping single samples to catch up, the sound now plays a hair faster or slower (under 0.5 %,
  too little to hear) until its buffer is back to size. It also starts at the buffer size you set
  instead of catching up for the first seconds.
- **Picture in picture as a video stops copying the picture when it closes.**
- **Sound in the stats and the logs.** With stats on, the line on the picture says how many times
  the sound ran dry. The line logged at the end of a session now says how the sound was played,
  how full its buffer was on average and at its lowest, how long its speed was corrected, and how
  many lost frames were covered: handy in a bug report.

## 10.7.4

- **Updates install when you quit, with no click (For #611).** On Windows, macOS and the Linux
  AppImage, a new release is now downloaded in the background (never while something is
  transferring) and installed as you quit PS5Upload. The update bar then just says "v10.7.4 ready ·
  installs when you quit", with **Restart now** if you'd rather not wait. This needs **Check for
  updates automatically** and **Install updates when I quit** (both on unless you turned them off)
  in Settings › Updates. A `.deb` / `.rpm` install, which asks for your password, still waits for you.
- **Fewer update notices.** Releases sometimes come several in a day; the notification center now
  says "update available" at most once a day. A newer release inside that day only updates the
  update bar and the sidebar dot.
- **"What's new" covers every version you skipped.** Going from 10.7.1 straight to 10.7.3 now shows
  the notes of 10.7.2 too, newest first, with a link to the full changelog when there are many.
- **Closed to the tray with an update waiting.** With "close to tray" on, closing the window doesn't
  quit, so the update doesn't install yet. The first time that happens for a release, PS5Upload
  tells you to quit from the tray icon (or choose Restart now) to install it.
- **Open update log (For #611).** Settings › Updates has a button that opens the updater's own log,
  which now keeps what the last installs did, including the ones that worked. Bug reports include it.

## 10.7.3

- **Pause a conversion, and the queue with it (For #631).** Workshop's ④ now has **Pause** beside
  **Cancel** while a game is being made: a package, a game image (`.ffpkg`, `.ffpfs`, `.exfat`), a
  compressed `.ffpfsc`, LZ4 asset packs, a game folder, or an archive being unpacked. Paused, the
  work stops at its next chunk and uses no processor or disk until you press **Resume**; **Cancel**
  still works while paused. The queue waits for it (⑤ says **Paused — the queue waits**), and the
  speed and time left leave the paused time out. Over the API: `POST /api/jobs/{id}/pause` and
  `/resume`.
- **Use less of this computer (For #632).** One switch, in Settings › Workshop and under ④: while it
  is on, converting uses about half your processor and runs at low priority, which also puts
  its disk reads and writes behind other apps'. Your computer stays quick for other things; the
  conversion takes longer. It applies to a conversion that is already running, and it is kept by the
  engine, so the web UI and Docker follow it too. This is used instead of a "use N% of my CPU" slider,
  which Windows, macOS and Linux can't hold to the same way.
- **Load a save file: clearer, and more files work (For #633).** Picking a save *backup* (the zip that
  sits beside a save file and looks alike) said only "this is not a shared save (no manifest)"; it
  now says it is a backup, which only works on the PS5 that made it, and how to make a save file to
  move a save to another PS5. The error also names the file you picked. A save file that was
  unpacked and zipped again still loads: by its parts' folder names when its manifest was lost, and
  with the extra folder Windows' "Send to › Compressed folder" puts around it.
- **SMB: a share typed with folders now connects.** `Media/Games/PS5` (or a pasted
  `\\nas\Media\Games`) in **Share** gave `STATUS_BAD_NETWORK_NAME`: the server only knows the share's
  own name. Now the first name is the share and the rest is where browsing starts, for new and
  already saved connections, and a wrong share name gets a plain explanation.

## 10.7.2

- **Switched-on cheats now apply once the game is ready, and stay applied (For #627).** The helper
  used to try a game's saved cheats once, right when the game started. When the game's code was not
  loaded yet, that try failed quietly and nothing tried again, so a switch could read On while
  nothing was applied, until you switched it Off and On. Now each switched-on cheat is tried again
  every few seconds until the game is ready for it, checked after it is written, and put back if the
  game undoes it (a loading screen or coming back from rest mode; at most 5 times in 2 minutes).
  Cheats that don't match the game version, or that the game changed itself, are left alone; a game
  patch whose code isn't found gives up after about a minute. The crash guard now also watches a
  cheat that only applies later in the game, and paused games and the engine switch work as before.
  A cheat its file switches on by itself now stays Off once you turn it off.
- **See what actually happened to each cheat.** Under each switched-on cheat (Cheats, the game's
  page, Play's Game panel and Minion › Cheats) a short line says **Applied ✓**, **Waiting for the
  game to load…**, **Couldn't apply:** and why, or **The game changed this; not touched**. The TV
  shows one notification when the game's cheats are applied and one for each cheat that couldn't
  be, with the reason, and the helper's log says why too.
- Thanks to jass4l for the very detailed report, down to the exact patch, the code path and the logs
  from the console.

## 10.7.1

- **Pairing with the PIN shown on the PS5 tries again by itself (#609).** On a PS5 Pro with FW
  11.60 the console dropped the connection on the first try (sometimes showing CE-110024-8
  "Something went wrong") and accepted the same PIN on the next. The app now retries a dropped
  connection twice, two seconds apart; a refused PIN is never retried. If it still fails, the
  message says to press Pair again, since the same PIN works while the PS5 shows it.
- Tested by the #609 reporter on FW 11.60: native keyboard & mouse devices start and stop
  cleanly there too.

## 10.7.0

- **Add games to Workshop's queue while one converts (For #621).** While a game is being made,
  games picked or dropped under **① Game**, picked **On the PS5…** or sent with **Convert first**
  now go into **⑤ Queue** (dropping and the PS5 picker did nothing before) and are made after it,
  one at a time and in order, without pressing Start. A dropped folder of games adds each game in
  it, and the game being made is not added again. The first queued game starts once you put the
  finished game's result away (**Convert another game**), so its Install, Launch and Delete
  buttons stay until then; after a build that failed, the queue waits for you. This follows
  **Start the queue when you add something**; with it off they wait for **Convert N queued**.
  Installs still go on to Upload & Install's queue as before.
- **Rebuild AMPR index (For #621).** A backported game that reads its files through libSceAmpr
  needs an `ampr_emu.index` that matches its files, or it can crash or stop at start. Workshop's
  new **Rebuild AMPR index** makes it again from the game's files, without converting: a folder on
  this computer or on the PS5 gets it in place (the old one kept once as `ampr_emu.index.bak`,
  and you are told how many files it lists and whether the old one differed); an `.exfat`,
  `.ffpkg` or `.ffpfs` image gets an edited copy with it (the image is not changed); a `.ffpfsc`
  is compressed and read-only, so it offers to convert it again (rebuilding the same image again
  makes `-edited (2)`). A folder on the PS5 that is a mounted image is refused, so the image is
  never changed by it. It is only offered for a game that uses libSceAmpr. Thanks to
  Constantine-HD for both ideas.

## 10.6.0

- **Remote Play Unlock (earthonion) in the payload catalogue.** Lets Remote Play stream games
  and apps that forbid it (refused at start, a "can't be streamed" notice, or a black picture) by
  patching the PS5's Remote Play service in memory. Firmware 3.20, 10.01, 12.00, 12.70 and 13.60;
  load it again after every reboot, or add it to your autoloader. Payloads whose only release is a
  pre-release (like its rolling `latest`) now download too.
- **Save Data is laid out around what you do with a save.** Each game shows one row per user
  with when it was last backed up ("Backed up 2 hours ago", or "Not backed up yet" in amber) and
  four actions: **Back up now**, **Restore…** (the game's backups, newest first), **Copy to…**
  and **Open**. A short "How saves work here" card explains them once; dismiss it when you know.
  Backing up to a `.zip` on this computer and the USB actions are under **More** (desktop app).
- **Copy a save to another user on the same PS5 (For #612).** **Copy to… › Another user on this
  PS5** lists the console's other users: those with a save of the game can be picked, the others
  say what to do first (start the game once as them and save). The engine shares the save and
  puts it into theirs in one go, so no file lands in your Downloads; their save is backed up
  first and put back if anything fails, and it is refused while the game runs. A console with
  two or more users shows a tip pointing to it.
- **Restore a backup to another user (For #612).** **Restore… › Restore to another user…** puts a
  backup of one account's save into another account's save of the game on the same PS5, with the
  same rules.
- **A game's save is one thing.** Many games keep several parts (`sdimg_STARBOARD`,
  `sdimg_sce_sdmemory`, …). Share (now **Copy to… › Save as a file for a friend or another
  PS5**) puts every part in one `.zip`, and **Load a save file** puts each part into the part of
  the same name, all backed up first and all put back on failure. If the target lacks a part,
  nothing changes and the message names it ("…'s STARBOARD isn't on Ben yet: start the game once
  as Ben and save"). No more picking a raw image name. Files shared by earlier versions still
  load; a file saved by 10.6.0 needs 10.6.0 or later.
- **Fixed: picking a save in "Which save of PPSA…?" did nothing**, and it listed the console's own
  backup copies (`sdimg_sce_bu_…`). The picker is gone from sharing and loading; Open, the only
  place a single part is still chosen, names the parts ("STARBOARD", "main save") and never
  offers the console's backup copies.
- **A restore that fails part way puts the save back** as it was, from the backup taken just
  before it.
- **A failed save copy never leaves the old save under one still open.** Closing the save is
  tried again a few times (a dropped connection included); if the PS5 still holds it open, the
  save there before is not put back over it, and the message names the backup to restore with
  **Restore…** once the PS5 can be reached.
- **A save too big for the other user's save is refused before anything changes.** A PS5 save
  has a fixed size; the message gives both sizes and what to do.
- **Backups made on another PS5 are refused.** An encrypted save only opens on the PS5 that made
  it, so new backups note their console and **Restore…** refuses one from another PS5 up front
  (use **Save as a file** on that PS5). Older backups are not checked.
- **Automatic backups wait for the game to close.** A running game's save is skipped and backed
  up on the next pass after it closes, never copied while the game may be writing it.
- **PS1 emulator saves.** PSSwanStation's (PPSA99248) memory cards and saved states are listed,
  backed up and restored in Save Data like the PS2 emulators'. Thanks to EnriqueWood (#618).
- **Save Data rows wrap instead of squeezing.** A save's buttons move to a new line when they
  don't fit, instead of crushing its details to one letter per line. Thanks to EnriqueWood
  (#619).
- **Scripts and AI agents can see and play Remote Play without taking it over (#615).** On the
  engine's computer, `GET /api/ps5/rp/frame` returns the picture the app shows now (PNG or JPEG,
  with its size and age), `POST /api/ps5/rp/input` holds buttons, sticks and triggers for up to
  5 seconds as one more controller next to yours, and `/api/ps5/rp/input/release` lets go.
  `GET /api/ps5/rp/session` now gives the session's id, and a request naming an old session is
  refused. Nothing on screen changes, no second stream starts, and none of it is reachable from
  other machines. See [AUTOMATION.md](https://github.com/phantomptr/ps5upload/blob/main/AUTOMATION.md); not a
  stable API yet (#430).
- **Local-only endpoints refuse requests that don't address localhost.** The automation routes
  and the keyboard & mouse socket answer only requests to `localhost`, `127.0.0.1` or `[::1]`, so
  a web page can't reach them by pointing its own name at this computer.
- **The Remote Play microphone no longer switches off when a button is pressed.** Any controller
  change (yours, a phone's) turned the experimental mic off; now only leaving the stream does.
- **Save Data shows the games' names and covers.** A game is named the way Games names it (the
  console's own name, then the online one), in the list and in every dialog and message. A cover
  that can't load shows the game's initials (or a controller) instead of a broken image, and the
  name no longer shrinks to a few letters on a phone.
- **No more "changed Dec 31, 1969".** A save the console gives no date for shows none, in Save
  Data and in the PS1, PS2 and Switch emulator saves.
- Contributors' tests now also run on Windows (#620). Thanks to EnriqueWood.

## 10.5.1

- **Pressing Play no longer crashes the Linux app (#610).** On WebKitGTK 2.54 (Fedora 44 and other
  current distros) the whole window died the moment Play checked which video formats it can
  decode, whenever WebKit's DMA-BUF renderer was off, which the app does on most AMD and Intel
  machines. WebKit wanted a graphics display the page had not made yet; the app now makes it
  first.
- **If Play ever crashes while the picture starts, the next launch recovers (Linux).** The app
  notices, decodes the picture without the graphics card from then on, and says so once.
- **Settings › Window › Graphics › Hardware video decoding (Linux).** Off decodes Remote Play's
  picture in software (GStreamer's graphics-card decoders are ranked out; applies after a
  restart). Safe graphics mode turns it off too, and `PS5UPLOAD_SOFTWARE_VIDEO=1` does for one
  launch. The startup log says which is used (`[linux] video decoding: …`).
- **Updating the Windows zip copy works again, and leaves nothing behind (#611).** "Install and
  restart" (and installing updates automatically) closed the app without installing anything and
  without opening it again, and every launch downloaded the same update once more. The install
  ran in a hidden PowerShell script after the app had quit, the same pattern the Windows setup
  stopped using in 9.0.1 because security software and policies can block it. PS5Upload now puts
  the new PS5Upload.exe in place itself before it closes, starts the new version, and the new
  version tidies up. If anything goes wrong the app stays open on the old version and says why.
- **Updates no longer pile up in Downloads (#611).** An update the app installs itself is
  downloaded into its own folder, reused if it's already there, and deleted once the new version
  starts. Only a download you install by hand still goes to Downloads. Old update downloads that
  earlier versions left there are listed in Settings → Updates with a **Remove** button; nothing
  is deleted without asking.
- **A failed update is said once and not retried in a loop.** If an install didn't take (on any
  system), the next launch says so with the reason, and that version isn't installed by itself
  again. Settings → Updates and the update bar offer **Try again** and **Download page**.

## 10.5.0

- **Home's Recent games shows more games, at a sensible size.** The covers keep about the size of
  a console's home screen instead of three filling the whole width, so a wide window shows six or
  seven; up to twelve of your newest games are there, the row scrolls sideways, and with a mouse
  the arrow buttons beside it page through.
- **Pause an upload, send something else, carry on.** A running upload has a **Pause** button,
  on the Upload & Install queue and on the Files screen alike. It stops the upload keeping what
  already reached the PS5, marks it **Paused**, and the next item goes. **Resume** puts it back in
  line where it was and it continues from where it stopped (nothing is sent twice); with nothing
  else running it starts at once. Paused stays paused after you leave the screen or restart the
  app. Asked for by Marc.
- **Send now.** A waiting item has **Send now**: the upload running on that console pauses, this
  item goes, and the paused upload carries on by itself when it's done (or fails). Several Send
  nows run in the order you clicked them, and the paused upload continues after the last one. An
  upload you paused yourself is never resumed for you. Still one transfer at a time per console.
- **Remote Play asks for your PS5 passcode instead of giving up (#608).** If the user you play as
  has a sign-in passcode, a box over the stream asks for its four digits when you press Start (a
  number pad on phones), and asks again if it was wrong. It goes straight to the console and is
  never saved. Cancel ends the start. Wake & sign in asks the same way (Cancel leaves the PS5 at
  its sign-in screen); automatic wakes for uploads don't ask and just wake the console. After five
  wrong passcodes the app stops asking and says to enter it on the PS5.
- **"The PS5 is waiting at sign-in" (#608).** Playing a game, the native keyboard & mouse or a new
  avatar with nobody signed in now says so once, with a **Sign in** button (Wake & sign in, and
  the passcode box if the user has one). Nothing changes while a user is signed in.
- **The passcode stays on the device that started the stream (#608).** A phone used as a
  controller or watching shows "Waiting for the passcode on <computer>" instead; watchers never
  get the box or the code. The FAQ has a short "My PS5 profile has a passcode" answer.
- **Pair with the PIN shown on the PS5 (#609).** Play › Set up's pairing step (and Wake & sign in,
  when pairing fails) can now pair the way PS Remote Play and chiaki-ng do: open Settings › System
  › Remote Play › Link Device on the PS5 and type the 8-digit number it shows. It needs no helper,
  so it works on any firmware, including ones where the app can't make a pairing PIN itself.
- **A failed pairing says why (#609).** Instead of "the Remote Play request failed on-console",
  you see the console's own reason and code (for example "sceRemoteplayGeneratePinCode failed:
  0x…"), with the PIN pairing offered right there.

## 10.4.1

- **Keyboard & mouse in Remote Play now works on every firmware**, not only FW 13.60 (still the
  one it's tested on). A firmware without the PS5's virtual keyboard and mouse says it isn't
  available and keeps Controller. If it doesn't start on your console, it isn't tried again on its
  own: turn Keyboard & mouse (or Mixed) on again to retry, and tell us your firmware.

## 10.4.0

- **Your computer's keyboard and mouse as the PS5's own, in Remote Play (FW 13.60).** Settings ›
  Controls has three modes, kept per game: **Controller** (the keys and mouse act as a controller,
  exactly as before, and the default), **Keyboard & mouse** (the PS5 gets a real keyboard and
  mouse, for games and apps that support them) and **Mixed** (a real mouse; the keys act as a
  controller, WASD moves). A button on the stream bar shows the mode and switches it, and
  Ctrl+Option+M (Ctrl+Alt+M on Windows and Linux) does too. Tested end to end on FW 13.60; other
  firmwares say it isn't available yet and keep Controller.
- **Click the picture to give the PS5 your keyboard and mouse; press and let go of Ctrl+Option
  (Ctrl+Alt) to get them back.** Ctrl+Option with another key still goes to the PS5. They also
  come back when the window loses focus, Settings or the text box opens, or the stream stops, and
  everything held on the PS5 is let go first. While they're released, keys work in the app again.
- **Hard to miss the way out.** The first capture shows a card with the keys to press; a faint
  "⌃ ⌥ to release" stays at the top while captured, and the card comes back when you seem to be
  trying to get out (Esc twice, ⌘ or the Windows key, pushing against an edge, clicking where the
  bar is).
- **Both shortcuts can be changed** in Settings › Controls › Shortcuts: press the new keys, or
  Reset. A shortcut the app already uses, a single letter, or Esc alone is refused. Hold Esc to
  release is an option there too.
- **Phones and tablets as the PS5's touchpad and keyboard.** A Controller / Touchpad switch over
  the picture: drag moves the pointer, tap clicks, a two-finger tap right-clicks, a two-finger
  drag scrolls, tap then drag selects. ⌨ opens the phone's keyboard and types on the PS5. The
  phone-as-controller page has a Touchpad & keyboard tab as well.
- How it works: the console side is a small companion process the helper starts through the
  PS5's payload loader (port 9021), so a problem there never takes the helper down. The PS5 lets
  go of every key and button by itself if the computer goes quiet for 2 seconds. To turn it off on
  a console, create `/data/ps5upload/vinput.disable`.
- **Type into the PS5's on-screen keyboard during Remote Play (experimental).** When a game or
  the PS5 opens its keyboard, a text box shows over the stream (in full screen too) with the
  console's text in it, ready to type, and a phone opens its own keyboard. What you type reaches
  the PS5 as you go; Enter or Done keeps it, Esc or Cancel drops it, and the box closes when the
  PS5 closes its keyboard. The game gets no keys or controller presses while you type. Needs the
  engine from this version; not yet tried on a console.
- **Fixed: play time went to the wrong game.** The helper credited the first game it found
  running, so a game left in the background collected the hours of the one being played, and
  the one being played showed minutes. It now counts only the game that is actually running in
  front, nothing while the console sleeps, and bringing a game back to the front is not a new
  launch. Times recorded before stay as they were; Reset play time on the Games tab clears them.
- **After an AppImage update the app starts again through PS5Upload.sh** when it sits beside the
  AppImage, so its rescues for FUSE and the picture apply to the new version too.
- **Workshop: save each next to its source.** A new option under Options puts every package,
  image or folder in the folder that holds its game or image (never inside a game folder),
  instead of the one Output folder. It is remembered. If the name is taken there, " (2)" is
  added; nothing is overwritten. Games on a server or the PS5 still go to the Output folder.
- **Workshop: Convert to folder.** A game image (.exfat, .ffpkg, .ffpfs, .ffpfsc) or a debug
  package now shows a Convert to folder button under ① Game. Pick where it goes; the run shows
  its progress and Cancel under ④, and it stops before writing when that drive is short of room.
- **Workshop is more compact.** Smaller drop area, one-line choices under ② What to make,
  compression levels in one row on a wide window, and tighter spacing. While ④ is scrolled out
  of view, a slim bar at the bottom keeps its main button in reach.
- **Remote Play on Linux: the picture arrives sooner.** The engine held each frame back until
  the app acknowledged the one before, and Linux delays that while the app is sending your
  presses: about 10-30 ms more delay, the high "net" figure in the stats on Linux. Frames now go
  out at once.
- **Remote Play's stats estimate input delay:** "input ≈ X ms, plus the game's own time", from
  the round trip to the engine, the engine's round trip to the PS5 and the picture's own delay.
  Hover it for what is and is not counted.
- **Fixed: Remote Play reported sound loss that never happened.** A late or repeated sound packet
  made a whole moment's sound count as lost, which can make the PS5 lower the picture's bitrate, and
  could bring up the 720p offer on a good network.
- **Drag to reorder the queue.** Hold the grip at the left of a waiting row and drop it where it
  should go, with a mouse, pen or finger. The same rules as the arrow buttons apply: a row moves
  only among the waiting rows of its own console and kind (base game, update, DLC). The arrows
  stay for the keyboard; Esc cancels a drag.
- **Archive installs say where they unpack, and check the space first.** Before you start, the
  card shows the PS5 folder the packages go to, how much they need and how much is free on that
  drive. When they certainly cannot fit, Install is refused with a clear message; when they may
  not fit, it warns.
- **The unpacked packages are deleted after a fully successful run.** When any install fails the
  folder stays, so a retry works, and the message says where it is.
- **Leftovers from earlier runs can be removed.** The card shows "N leftover unpacked folder(s)"
  with their size and a Remove button; folders a queued install still reads are never touched.
- **A more compact Upload & Install.** The drop area is shorter (a small icon beside its title,
  what each kind becomes in two columns), so Choose file and Choose folder are on screen without
  scrolling. Once something is chosen it shrinks to one slim row that still takes drops and adds
  more. Cards are tighter, and the Upload / Stream & install buttons stay at the bottom of the
  window however long the options above them are.

- **Fixed: "Install and restart" did nothing in the Linux AppImage on some systems.** The update
  script inherited the AppImage's own library paths, so on Arch the system shell loaded the
  bundled, older readline and quit at once: the app closed and the update was never installed.
  The script now starts with the system's own libraries. Thanks to aypro (#604).
- **PS2 saves are backed up.** The memory cards and saved states of the PS2 emulators Crux2
  (PPSA99249) and PS5SX2 (PPSA99203) are backed up with the PS5 saves, locally and to a server,
  each as one save under the emulator's title; "after a game closes" means after the emulator
  closes. Where PS5SX2 keeps them loose in `/data/PCSX2`, only its `.ps2` and `.p2s` files are
  taken, never its BIOS, games or caches. Thanks to EnriqueWood (#602).
- **PS2 saves in Saves.** "PS2 emulators (Crux2, PS5SX2)" lists each emulator's memory cards and
  saved states with Back up now and their backups, so you can restore them in the app. Close the
  emulator first: a restore is refused while it runs, and a restore into `/data/PCSX2` is refused
  if the backup holds anything other than that save's own files.
- **Short guides** in the FAQ and on the website: using PS5Upload from a phone (the app, a
  browser, the console's own page) and getting started on iPhone, playing away from home over a
  VPN such as Tailscale (and what doesn't work that way), waking the PS5 without the TV turning on
  (HDMI-CEC), and reading Play's delay stats (net · queue · decode · screen).

## 10.3.0

- **Remote Play's Settings open over the stream.** Every Settings button (on the picture's bar,
  beside Start, in the menu) opens the same panel: at the right edge on a computer or tablet, a
  sheet from the bottom on a phone. In full screen it opens inside full screen, so the game keeps
  showing and playing next to it, and nothing leaves full screen any more.
- **Easy to close:** ✕, Esc, a click or tap beside it, the Settings button again, or a swipe
  down on a phone. Esc closes Settings instead of pressing ○, and never leaves full screen.
- **Settings in four tabs:** Picture, Sound, Controls (with controllers, controller buttons and
  keyboard keys) and Session. It opens on the last tab you used, and the arrow keys move between
  tabs.
- **While Settings is open, the game gets no keys or controller presses**, so arrows and typing
  work in the settings; play goes on as you close it.
- **Picture, frame rate, video decoding, video format and Keep playing can be changed during a
  stream.** They say "Applies when you start again"; everything else applies at once.
- **Switch saves are backed up.** The saves of ProsperoEden, the Switch emulator (PPSA99008), are
  backed up with the PS5 saves, locally and to a server; "after a game closes" means after
  ProsperoEden closes. Thanks to EnriqueWood (#600).
- **Switch saves in Saves.** "Switch games (ProsperoEden)" lists each game's save per profile,
  with Back up now and its local and server backups, so you can restore one in the app. Close
  ProsperoEden first: a restore is refused while it runs.
- **A refused restore says why** under the game's backups, not only in Notifications.
- **Fixed: a restore could leave old files in a big save.** A save folder with more than 256 files
  was emptied only in part before the backup went in, so stale files stayed mixed with the
  restored ones. The whole folder is emptied now.

## 10.2.1

- **Fixed: Play crashed on a Mac with a DualSense connected.** The app quit while starting or
  stopping Remote Play, often several times in a row (10.1.0 and 10.2.0). The controller is now
  read from one place for the whole session, so starting and stopping streams is safe again.

## 10.2.0

- **Updates are checked before they install.** Each release now publishes the SHA-256 of every
  download, and the app checks the file against it; a file that doesn't match is deleted and
  nothing is installed.
- **One-click updates for a .deb or .rpm install on Linux.** Install and restart asks for your
  password with the desktop's own prompt, installs the package and opens the new version. If you
  close the prompt (or your desktop can't show one), the command to run is shown as before.
  rpm-ostree systems (Bazzite, Silverblue) still get the command, since the change applies after
  a reboot.
- **Install updates when you quit** (Settings › Updates, on by default). A downloaded update is
  installed as you quit PS5Upload, never while something is transferring, and the app stays
  closed. Not for a .deb or .rpm, which needs your password.
- **What's new after an update:** the first launch of a new version shows its release notes once.
- **Skip this version** in the update banner and in Settings › Updates: no banner, badge or
  automatic install for that version until a newer one comes out.
- **Linux: the "keep the PC awake" hold ends with the app.** A transfer's sleep block outlived an
  app that was killed and kept the PC awake until a reboot; it now ends when PS5Upload does.
- **Remote Play runs at 60 fps in the Linux app.** WebKitGTK converted every frame to RGB on
  the CPU as it was drawn (12 ms of each 16.7 ms frame at 1080p), so frames backed up: about
  40 fps and over 100 ms of delay. The app now hands the GPU the frame's own YUV planes and
  converts there (about 1 ms a frame).
- **Convert checks that a folder is a whole game (#596).** A folder without
  `sce_sys/param.json` (or a PS4 game's `param.sfo`) is refused up front, with a hint to pick
  the game's own folder, instead of becoming a package or image that never launches.
- **The web UI says when a new release is out.** A page served by a self-hosted engine (Docker,
  a NAS) shows the update bar too; Details has what's new and, for Docker, the command to copy.
- **Remote Play explains any refusal at the start.** A code nobody has explained yet (such as
  80108b26) now comes with what to check: the console's Remote Play switch, Allow for this user,
  and pairing.
- **Android updates install from inside the app.** Tap Download and install: the app downloads the
  APK for your phone (with progress), checks it, and Android asks "Update?". The first time,
  Android asks you to allow PS5Upload to install apps. Open download page stays as the fallback.
- **Controllers work in Remote Play on Linux where the system webview can't see them.** On
  distributions whose WebKitGTK is built without controller support (Ubuntu 26.04, for one), the
  app now reads plugged-in controllers itself, so a DualSense or Xbox pad drives the console.
- **Full GPU rendering on current NVIDIA Linux setups.** With NVIDIA driver 555 or later on
  Wayland and WebKitGTK 2.46 or later (the .deb and .rpm), the app no longer turns off WebKit's
  GPU compositing and DMA-BUF renderer: lists scroll smoothly, Remote Play's picture has less
  delay, and Sharpen and upscaling work in the Linux app. Every other setup, and the AppImage,
  keeps the white-window workarounds as before; on those Remote Play draws without WebGL, as it
  did in 10.0.3, because WebGL lags there.
- **Safe graphics mode for a white or blank Linux window.** Settings › Window › Graphics turns the
  workarounds on whatever the app detected, from the next launch. If the window can't be used,
  start the app with `--safe-graphics` or `PS5UPLOAD_SAFE_GRAPHICS=1`. What the app read and chose
  is in the startup log.
- **The Linux app quits cleanly when it is sent SIGTERM, SIGINT or SIGHUP.** Stopping it with
  `kill` left WebKit's web process crashing, and Ubuntu showed a crash report each time.
- **Remote Play shows where its delay goes.** The stats overlay adds each frame's stages, measured
  rather than estimated: network (engine to app), queue, decode and draw, as medians over the
  last 2 s. The same numbers go into the app's logs (and so into a bug report) once a minute.
- **A Remote Play picture that freezes while the stream runs comes back by itself.** When the
  video decoder stops giving pictures without an error, the app starts a new one and asks the
  PS5 for a fresh keyframe. After three tries it says so instead of trying forever.
- **Fewer lost Remote Play keyframes on macOS and Linux.** The engine now asks every system for a
  large network receive buffer (it did on Windows only), and logs the size it got.

## 10.1.0

- **Remap controller buttons in Play.** Settings › Controller buttons: choose which PS5 button each
  button on your controller sends (swap ✕ and ○, turn a button off, put Create on L3...). It works
  for every controller, and Reset to defaults puts it back.
- **Sharpening and upscaling is one choice in Play's picture settings:** Off, Sharpen (AMD
  FidelityFX RCAS) or Upscale to the screen (AMD FSR 1), with Sharpen setting how strong. Your
  earlier Sharpen and Upscale settings carry over.
- **The picture is drawn on the graphics card (WebGL) all the time**, so turning a picture tool on
  or off no longer changes how it is drawn. With every tool off it looks exactly as before. A
  device without WebGL keeps the old way.
- **HDR in Play (experimental).** Settings › Video format › HDR asks the PS5 for its HDR stream
  and shows it in HDR. It is offered only where it can work: an HDR screen, a device that decodes
  HEVC Main10, and a browser that draws HDR (WebGPU, as in Chrome or Edge). If HDR doesn't work,
  the app tells you and goes back to Auto. Sharpening, upscaling and colour stay off in HDR.
- **Play: a DualSense's adaptive triggers** (desktop app). With a DualSense connected to the
  computer, the console is told it is one, and games set the triggers' resistance as on the PS5.
  They are let go when the stream ends or the app quits. Settings › Controls › *DualSense effects*.
- **Play: DualSense haptics over USB** (desktop app). PS5 games' haptics play on the controller
  plugged in with a cable; over Bluetooth they become rumble instead. On a Mac, set the
  controller to 4 channels in Audio MIDI Setup for haptics.
- **Play: motion controls with a DualSense** (desktop app): its gyro and accelerometer reach the
  console, for gyro aiming and tilt.
- **A new look for the on-screen controller in Remote Play:** thin light outlines with a faint
  fill over the game, so the picture shows through. Shoulders stacked in the top corners, a
  four-key D-pad and the face buttons at mid height, the sticks lower toward your thumbs,
  Create and Options in the bottom corners. A key fills in while you press it.
- **The controller fits the screen:** bigger keys on a tablet, smaller on a small phone, and
  every key stays at least finger-sized. Size (Small, Medium, Large) and opacity (now down to
  25%) are in Remote Play settings.
- **Phone held sideways in full screen:** the menu button is at the bottom middle, under PS.
- **Hush is in the Payloads catalogue:** it turns off the PS5's background gameplay recording
  (by disco-trooper). The download is checked against the release's SHA256SUMS.
- **Hush has a card on "On your PS5"** that shows whether it runs, whether it is on, its mode and
  the newest lines of its log, with an On/Off switch that changes only `enabled=` in its config.
- **Play works with Hush (#561):** Hush also turns off the encoder Remote Play needs, so a stream
  had no picture. Start now asks to pause Hush while you play (about 20 s) and turns it back on
  when the stream ends; Settings › Always pause Hush for Remote Play skips the question. If the
  app closes mid-stream, Hush's card offers to turn it back on. A stream that fails while Hush
  was on names it as the cause and suggests restarting the console.
- **Play › Set up has a new step, No payload blocks Remote Play,** that ticks by itself when Hush
  is off or not loaded.
- **"Remote Play is switched off" is said plainly.** When the PS5's own Remote Play switch is off,
  Start showed "session init refused (HTTP 403): 80108b12". It now says to turn on Settings ›
  System › Remote Play › Enable Remote Play on the console, and the setup guide says that
  switch is the one that counts.
- **Fixed: Download couldn't be tapped in the Files ⋮ menu on a phone.** With the menu opened
  upwards, its first item sat under the status bar, where Android takes the tap. The menu now
  stays between the status and navigation bars.
- **Details on "Update available" shows what's new.** It opened Settings, where the release
  notes were far down the page as raw text; it now opens the notes, with a link to the release
  on GitHub.
- **"Helper updated" in plain words.** The notice says which version the PS5 starts after its
  next restart, without file paths, and only once per console and version.

## 10.0.3

- **Fixed: after waking the PS5 from rest mode, the app said the helper was down (#593)**, and
  sending it again left two copies running. The helper survived rest mode but stopped listening;
  it now listens again right after the wake, and sending it again always leaves exactly one copy.
- **The helper shows as `ps5upload.elf` in Payload Manager**, never `payload.elf` (the name the
  loader gives anything sent to it) or one of its own thread names.
- **The helper is steadier when it is replaced:** a running backported game keeps its fakelib
  overlay, a Sony call in progress is finished instead of cut off, cheats applied just before
  aren't paused, and a crash can no longer leave it spinning with its port held.
- **Clearer delete and copy errors:** they name the file or folder and the reason ("Permission
  denied"), and deleting a folder removes everything it can instead of refusing the whole folder.
- **PS5Upload Minion can open on Cheats (#584):** Settings › Start page. With a game running you
  land on its cheats.
- **Linux app: Play shows the picture in H.264**, which stayed black. The Linux app's video
  decoder takes H.264 only in the form MP4 files use, so the stream is now handed over that way
  (on every system, which changes nothing elsewhere).
- **Linux app: Picture in picture opens.** It said it couldn't, because the Linux webview refused
  to open the small window.
- **Linux app: game icons show, and the microphone works in Play.**
- **Back up saves to a network share (#592).** Saves › *Backups to a network share*: pick a folder
  on an SMB server (or any server under Connections), then back up every few hours or each time
  you close a game, for the consoles and users you choose. Each copy is read back from the share
  and checked before it counts, and a bad one is deleted. Restore any version from the game's
  page; the current save is backed up first.
- **The DualSense touchpad works in Play (#589)**, finger and click, in the desktop app on macOS,
  Windows and Linux (read straight from the controller), and in Chrome or Edge with
  Settings › Controllers › *Use the DualSense touchpad*.
- **Remote Play holds up better on Windows and Wi-Fi.** A passing network error no longer ends
  the stream, Windows gets the same larger video buffer other systems had, and lost control
  messages are sent again. A stream whose connection really dies now says so instead of freezing
  on the last picture, and one slow check no longer flashes "engine unreachable".
- **RAR sets past `.r99` extract (`.s00`, `.t00` …).** Old-style sets go `.rar`, `.r00`…`.r99`,
  then `.s00`…; only the `.r` part was picked up, so extraction stopped a third of the way. A
  failed extraction no longer leaves temporary files on the computer (Windows kept them when a
  file was still locked for a moment); leftovers from earlier runs are cleared at start.
- **Installer: updating it no longer fails the first install afterwards.** The old installer
  could not let go of its port in time. It also can't be stopped in the middle of an install any
  more, recovers by itself when its connection breaks instead of using a whole CPU core, and
  shows in the console's process list as `ps5u-installer`.
- **Fixed: a payload from a repo you added was stored in Payload Manager as "Custom <code>".**
  Store in Payload Manager uses the name the app caches a download under, and with no name
  given for a custom repo that was its internal id (`custom-3fa9c21b04de.elf`). It now keeps the
  release's own file name (`MyPayload_v1.2.elf`). Download it again to get the new name.

## 10.0.2

- **Fixed: watching the stream on a phone never showed the picture** ("The picture could not be
  played here."), in H.264 and HEVC alike. A phone opens the watch link as plain `http://`, and
  browsers offer the video decoder the page used only on secure pages, so it worked on the
  computer itself and nowhere else. Phones and tablets now play it through the browser's own
  video player, sound included, a fraction of a second behind the computer.
- **The phone link doesn't open on Android 17?** Android now asks before a browser may reach
  devices on your network: allow your browser **Nearby devices** (Settings › Apps › Chrome ›
  Permissions). The phone panel says so under the link.

## 10.0.1

- **Share a save with a friend (experimental).** Saves › **Share** saves a PS5 save's contents as
  a `.zip`; on another PS5, **Use a shared save** puts it into that user's own save of the game,
  so the console keeps it as theirs: no account ID change needed. Your save is backed up first and
  put back if anything fails. Both consoles need PS5Upload; PS5 saves only.
- **Stream & install is back for several packages at once, and leads for one.** Since 8.7.0
  (when Upload and Install Package became one screen), packages picked or dropped together could
  only be uploaded first. The list's main button is now **Stream & install** with how many
  packages there are: they install one after another, a game before its update and DLC whatever
  order they were picked in (as before 8.7.0), and anything else in the list uploads in the same
  click. One package's main button is **Stream & install** as well, with
  **Upload & install** next to it as the fallback.
- **AppImage downloads.** Each release now also has the bare `.AppImage` (x64 and ARM64) next to
  the Linux `.zip`, for AppImage managers. On Wayland with an NVIDIA card it restarts itself with
  the system Wayland library, as the zip's `PS5Upload.sh` does.
- **Play:** the Console picker is gone from the stream bar (Play uses the console you have
  selected), **Start** is first in the row, and **Set up Play** stands out with its progress until
  it's done.
- **Fixed: on Windows, Play showed the picture enlarged and cut off on the right and bottom,**
  in every picture size, in the app and in Chromium browsers (Edge, Opera GX). Their hardware
  HEVC decoding on Windows reports each frame's visible picture smaller than it is, so only its
  top-left part was drawn (720p was fine; 1080p, coded 1920×1088, was not). The app now reads
  the real picture size from the stream itself and draws all of it; where a decoder's picture
  cannot be put right, it switches to software decoding by itself.
- **Play › Settings: Video decoding (Graphics card / Software) and Video format (Auto / H.264).**
  A way out if a graphics driver's decoder shows the picture wrong on some device.
- **Play picture:** with Upscale on, turning Crop to 21:9 on or off now reshapes the picture
  right away (it kept the old shape). The logs now say how the picture is laid out against what
  it draws, so a report of a picture cut off on Windows shows which it is.
- **Fixed: on macOS the engine could stop after an update and stay stopped** ("Connection refused"
  on 127.0.0.1:19113). The engine program is now replaced in one step instead of rewritten in
  place, the app restarts an engine that stopped on its own, and the notice says why it stopped.

## 10.0.0

- **Remote Play is now Play, at the centre of the app.** It sits right under Home in the sidebar
  and in the phone tab bar (Activity moved to More), with a **Play** card at the top of Home:
  one press to play (it wakes the console if it's resting), **Continue** the last game, or
  **Set up Play** with how far along you are. The card can be hidden; nothing else needs Play.
- **Play › Set up: a checklist that ticks itself.** Connect, sign in to a user, an account ID,
  the offline sign-in (np-fake-signin, run from the list; it ticks once the restarted console
  is back), Remote Play on, rest-mode settings, pairing (one button, right there) and the first
  picture. The console is read every few seconds, so each step ticks by itself and the next one
  opens. It replaces the guide that was in Accounts.
- **Play wherever a game is.** A game's page has **Play** (start it and stream it here) next to
  **Launch on PS5**; without Play set up, **Play here** opens the setup. Search has
  "Play {game}" for what the console has installed, and an install's notification opens the
  game with Play ready. "Remote Play" stays the name of Sony's own setting and app.
- **Fixed: one odd health-check answer could crash Home.** A report without its list of checks
  took the whole app down; it now counts as nothing to report.

## 9.11.0

- **Per-game controls in Remote Play.** The Game panel's new **Controls** tab sets the running
  game's own controls, kept per game on this device and switched by themselves with the game:
  **turbo** on any face button, shoulder, trigger or arrow (2–30 presses a second while held),
  **mouse aim** (with the pointer captured, the mouse moves the right stick, left click is R2 and
  right click L2; sensitivity and invert), and **macros** (a key plays a few presses in a row;
  pressing one of its buttons yourself stops it).
- **Picture tools in Remote Play.** Remote Play › Settings › **Picture**: sharpen, brightness,
  contrast, colour, **Crop to 21:9** (cuts the black bars off a game made for ultrawide screens)
  and **Sharp pixels** (hard-edged scaling for retro games). They apply at once, on the GPU, and
  screenshots and replays show them; with all of them off the picture is drawn exactly as before.
  A device that cannot keep up, or has no WebGL 2, gets the plain picture back with a notice.

- **Watch party in Remote Play.** The phone panel on the stream's bar now has a second code,
  **To watch**: anyone on your network scans it and watches the stream on a phone, tablet or
  computer browser, with sound after a tap (up to four). Watchers only watch until you press
  **Hand the controller** next to one of them; **Take the controller back** returns it. Each
  watcher gets its own copy of the stream, so on a busy network fewer watchers keep your own
  picture smooth.

- **Remote Play screenshots and clips go to Photos on a phone.** The iPhone and iPad app adds them
  to Photos (it asks once, for adding only), the Android app to the gallery's PS5Upload album, and
  a phone's browser offers **Save to Photos** (the share sheet's Save Image / Save Video) or a
  plain download. Remote Play › Settings › **Save screenshots and clips to Photos** turns it off;
  if Photos access is refused, they still save to Downloads and the app says so.
- **Fixed: an SFTP or FTP server's start folder outside your home folder said "No such file".**
  Paths were taken as inside the folder the server signs you in to, so `/mnt/games` was looked
  for as `/home/you/mnt/games`, and nothing above home could be browsed, even as root. New SFTP
  and FTP servers now use the server's own paths (**Browse the whole server**, on by default)
  and open in your home folder when no start folder is given. A server saved before keeps the old
  paths until you edit it and turn that on (re-add any games or favorites saved from it then).
- **Upscale the Remote Play picture to your screen (experimental).** Remote Play › Settings ›
  Picture › **Upscale to the screen (FSR 1)** brings the 720p/1080p stream up to the picture's
  own size on your screen, on the graphics card, with AMD FidelityFX Super Resolution 1:
  edge-aware upscaling, then sharpening (Sharpen sets how much). It is plain shader code, so it
  works the same on AMD, NVIDIA, Intel and Apple GPUs and on phones. Measured against plain
  smoothing it comes clearly closer to the original picture, with crisper edges. A device that
  can't keep up gets the plain picture back with a notice.
- **Remote Play pop-out on Windows: the picture showed only its top-left part.** The desktop
  app's pop-out window could lay its page out bigger than the window, so every picture size
  looked the same and the picture was cut. The pop-out now fits the player to the part of the
  window that shows. If it still happens for you, a bug report now includes the sizes involved.
- **Security: moving saves from a PS4 reads only from the save backup folder.** The engine took
  the folder to copy from straight from the request, so something on your network could have
  pointed it at any folder on this computer and had its files copied onto the PS5 (found by code
  scanning). It now has to be inside the save backup folder, where the wizard puts the PS4's
  files, with links and `..` resolved first.

## 9.9.0

- **Move saves from a PS4 (experimental).** Saves › **Move saves from a PS4** reads a jailbroken
  PS4's saves over its FTP server (GoldHEN's, usually port 2121), copies the games you pick to
  this computer, then puts them into a PS5 user's PS4 save folders. It is built to be safe:
  - The PS4 is only read; nothing is written, renamed or deleted there.
  - Everything is copied to your save-backups folder first and checked against the PS4's sizes;
    nothing reaches the PS5 until that is done.
  - On the PS5 only saves are written, only for the games you pick, and only into a save folder
    the console already made (start the game once on the PS5 and save, if a game is not ready).
    No users, system files, folder names or trophies are touched.
  - Each game's PS5 save is backed up first (marked "Before a PS4 save"), a running game is
    refused, and anything that does not look like a PS4 save is refused.
  - A save follows the account ID: the wizard shows the PS5 user's ID and stops if you enter a
    PS4 account ID that differs.
  PS4-format saves on a PS5 have mixed reports, so try one game first.

## 9.8.0

- **Instant replay in Remote Play.** Turn it on in Remote Play › Settings › **Instant replay**
  (the last 15, 30 or 60 seconds), and **Save replay** on the stream's bar (and in the phone's
  menu) saves what just happened as an MP4, with sound. The picture is saved exactly as the PS5
  sent it, never re-encoded; the sound is turned into AAC where the device can (so Apple's Photos
  takes it), Opus elsewhere. While it is on, the console is asked for a fresh keyframe every few
  seconds so a replay starts close to where you want it; nothing is saved until you press the
  button, and it works the same in the desktop apps, on phones and in the web UI.

## 9.7.0

- **Play any game on Remote Play, in one press.** A game's page has **Play on Remote Play** next
  to Play (for the connected console, once it is set up for Remote Play): the stream starts,
  waking the console and signing you in, the app waits for its helper to come back, then starts
  the game on the stream. Each step shows on the picture, with a Cancel. In the stream, the Game
  panel's **Play something else** lists the console's games (with a search) and starts the one
  you pick, closing the running one first with your say-so. Anything the console has installed
  or registered can be started: PS5 and PS4 games, folder games and fake packages.
- **Drop a package on the stream to install it.** Drag a .pkg or .fpkg onto the picture (the
  desktop app, or the web UI in a browser): it is installed on the streamed console **when you
  stop playing** (an install shares the network with the stream and can make it stutter), or at
  once with **Install now**.
- **The on-screen controller's touchpad can be pressed.** A finger held on the touchpad strip is
  now the DualSense's touchpad button, so combos like L1 + R1 + touchpad (to get back to an
  emulator's menu) work; a finger that slides is still a swipe only.

## 9.6.0

**Remote Play gets a Game panel.** A **Game** button on the stream bar (and in the phone's **⋯**
menu) opens a panel over the picture without stopping the game. It reads the console only while
it is open.

- **Game**: what is running, with a **Snapshot save now** button that backs up the game's save
  while you play. It waits for a moment when the save is not being written and checks the copy did
  not change mid-way, then keeps it with the game's save backups, marked **Taken while playing**.
  Snapshots are kept apart from the automatic backups (five of each), so they never push the
  automatic history out. Choose a folder in Saves › Automatic backups first.
- **Cheats**: the running game's cheats with their switches, the cheat engine switch, and the
  paused notice when a game closed right after its cheats were applied.
- **Console**: CPU and system chip temperatures (and the expansion SSD's), what the fan works to,
  the fan speed on request, and **Fan boost**: the fan keeps the console at 55 °C for 30 minutes.
  The boost always undoes itself: when you turn it off, when the stream ends, after 30 minutes, or,
  if the app closed in between, as soon as the console answers again. It never makes the fan
  quieter than it was.

**Fixes**

- **Restoring a save while its game runs is refused.** The game would overwrite it (or mix its
  next save with it); close the game, then restore.
- **Remote Play's microphone starts in the apps.** In every app (macOS, Windows, Linux, Android,
  iOS) pressing the mic ended in an amber dot: the apps' security rules refused how the mic loaded
  a part of itself. It now starts, and if it ever cannot, the button says why.
- **The Remote Play pop-out shows the whole picture (#566).** On Windows the small always-on-top
  window cut the picture on the right and bottom in every picture size.
- **Phone controller QR code on a computer with two networks.** When the PS5 is on one network
  and the phone's Wi-Fi on another, the link pointed at an address the phone could not reach.
  The panel now lists each of the computer's networks under the code: pick the phone's.
- Remote Play's Microphone and Motion controls are marked experimental, without "not yet tried"
  notes.

## 9.5.3

- **Back up your users' information (Accounts).** A new **Back up user information** card
  downloads a text file with every user on the PS5: their names, user IDs, account IDs (in hex,
  decimal and the base64 form Remote Play uses), how each account is activated, its sign-in
  details (online ID, date of birth, age), and step-by-step instructions for giving a new user
  an old account ID. Saves are tied to the account ID, so after a console reset, or a crash that
  loses a user, the file is what you need to get your saves back. It holds no passwords or
  Remote Play keys; keep it private all the same.
- **Phone screens scroll all the way down.** Payloads, Tasks and Help (FAQ, About, What's new)
  now leave room under their last row, so nothing stays stuck behind the bottom tab bar.

## 9.5.2

- **Remote Play full screen fits the screen, on every app.** Full screen now sits exactly on the
  window's edges. Before, it was placed in the page instead, so the top and bottom of the picture
  could be cut off even with **Fit**. The picture is now sized the way a video player sizes
  its video: **Fit** shows the whole picture at its own shape, with black bars where the screen's
  shape differs; **Fill** covers the whole screen and crops the edges; **Stretch** stretches the
  picture to the whole screen. Each one now looks different on every app (Fill and Stretch
  could look the same before).
- **Picture size is a menu in full screen.** The button on the full-screen bar now shows the
  current size and opens a list (Fit, Fill, Stretch), instead of stepping through them.
  On phones, the Fit / Fill / Stretch row in the **⋯** menu is unchanged.
- On a screen the same shape as the picture (16:9), the three look the same: there is nothing
  to add bars to, crop or stretch.

## 9.5.1

- **Remote Play full screen shows the whole picture.** With **Fit** (the default), the picture is
  now sized to the screen by the app itself, the way video players letterbox: always the whole
  picture, with black bars where the screen's shape differs, never cut off. Before, Fit relied on
  the browser scaling the picture, and full screen could be wider than the visible area (a
  scrollbar's width on Windows), so an edge could be cut off. **Fill** still crops on purpose and
  **Stretch** still stretches.

## 9.5.0

- **The cheat engine stays on after a restart (#550).** The helper remembers the cheat engine
  switch: once it's on, your switched-on cheats and the game's patches apply by themselves when
  their game starts, also after a reboot, with only the autoloaded helper. Before, it started off
  with every helper start, so after a reboot Minion showed the switches as On while nothing was
  applied. Turning it off is remembered too. Tested on a PS5: the switch held across helper
  restarts, on and off.
- **Minion tells "saved" from "applied".** While the engine is off (or the game is paused), switched-on
  cheats read **Saved**, not On, and Minion › Cheats has a button to turn the engine on or off, even
  before a game is running.
- **A crashing cheat can't crash its game on every start.** If a game closes within 30 seconds of its
  cheats being applied, twice in a row, or the console or helper stops in those 30 seconds, the
  helper pauses that game's cheats and says so on the TV and in the app. Switch any of its cheats to
  resume.
- **Remote Play: picture size in full screen.** Fit, Fill and Stretch change in full screen,
  without leaving it: a **Picture size** button on the full-screen bar (desktop) and a Fit / Fill /
  Stretch row in the **⋯** menu (phones). Before, Settings left full screen to change it, and on the
  page, whose box is the picture's own shape, all three look the same, so the change seemed to do
  nothing. Settings no longer says picture size waits for the next start: it applies at once.
- **Remote Play: microphone for voice chat (experimental).** Turn on **Microphone (experimental)**
  in Remote Play › Settings (off by default; sessions without it start exactly as before), and a
  **Microphone** button on the picture's bar (and **Mic** in the phone **⋯** menu) sends your voice to the PS5 for party and game
  chat. It's off until you press it, asks for permission the first time, shows a red dot while it's
  on, and turns off when you press it again or the stream ends. It follows chiaki-ng's microphone
  code.
- **Game Mode for Remote Play.** In full screen the Mac app turns on Game Mode, and so do the iPhone
  and iPad apps (iOS 18 and later). While you play, the desktop app keeps the computer and screen
  awake, on Linux it turns on GameMode (`gamemoded`) if it's installed, and the Android app asks for
  steady performance and a TV's game mode over HDMI. Windows doesn't let an app turn on Game Mode;
  the FAQ says how to mark the app as a game in Game Bar. Remote Play › Settings says what applies
  on your device.
- **Remote Play in the web UI names the browser it's made for.** In Firefox, Safari and others it
  says Chrome or Edge work best and what this browser misses (Esc as the controller's ○ in full
  screen, picture in picture). It can be dismissed.
- **Every phone controller, and any controller the browser doesn't know.** Phone controllers (Backbone,
  Razer Kishi, GameSir, Scuf Nomad, ELO Vagabond...) and other pads play Remote Play like any
  controller. One the browser doesn't recognise used to do nothing; it now plays in the usual layout,
  and Remote Play › Settings › Controllers maps any controller by pressing its buttons in turn, and
  gives extra back buttons any PS5 button. The Android app also forwards controllers to the page
  itself, and the iPhone app keeps the page focused, so they reach Remote Play there.
- **Your phone as the controller for Remote Play on a computer.** Scan the QR code from the stream's
  bar, or tap **Use this device as its controller** in the phone app and allow it on the computer:
  the phone becomes a full-screen controller that plays along with the computer's. Only the
  controller page is open to the network, and only with the code's key or your OK.
- **Motion controls (experimental):** a phone's gyro and tilt as the controller's motion sensors,
  in the apps.
- **Remote Play: screenshots and clips.** A **Screenshot** button on the picture's bar (and in the
  phone's **⋯** menu) saves the picture as a PNG at the stream's own size. **Record a clip** records
  the picture and the game's sound, with a recording light and its time on the picture; stop it to
  save the clip (MP4 where the device records it, else WebM). The apps save into Downloads (the
  Files app on iPhone); the web UI downloads them.
- **Remote Play shows its latency.** With Stats on, a **Latency** line shows the round trip to the
  engine and the decode time. The PS5's own leg can't be measured (no shared clock), so it isn't
  guessed at.
- **Remote Play: Low latency.** A new setting (off by default) for the least delay: the smallest
  sound buffer and a 2-frame picture queue instead of 6. On a busy network it drops more frames.
- **Remote Play offers 720p on a busy network.** When a 1080p stream keeps losing frames for about
  10 seconds, the picture offers **Switch to 720p** (once per session, never back up by itself).
  It restarts the stream, waiting out the ~12 s the PS5 holds its last session. **Lower quality on a
  busy network** in Settings turns the offer off.

## 9.4.1

- **Remote Play on Linux shows the picture without extra installs (#548).** The Linux `.zip`
  (AppImage) now carries GStreamer with its H.264 decoder: before, on Arch, CachyOS and other
  distributions without that decoder, Remote Play failed with "No decoder found for codec
  avc1…", and installing it on the system didn't help the AppImage. The `.deb` and `.rpm` now
  recommend the decoder packages, so a normal install brings them.
- **No decoder, no wake.** The app checks for an H.264 decoder before it wakes the console. Without
  one it ends the session cleanly (it used to retry forever) and says what to install, with the
  command for Arch, Debian/Ubuntu and Fedora.

## 9.4.0

- **Backporting uses ShadowMount+'s own controls (1.7beta8 and later).** To write the backport
  into a game image, the app now asks ShadowMount+ to mount that one game read-write and to
  unmount it after: it takes well under a second instead of half a minute or more, and no longer
  fails with "has not mounted" when the image isn't mounted, which with ShadowMount+'s default
  settings is every idle image. ShadowMount+ postpones its scans while the image is held, and
  `config.ini` is left alone. Tried on a PS5 Pro with ShadowMount+ 1.7beta11. Older versions,
  or one set to answer only on the console, still get the previous method.
- **The ShadowMount+ panel shows its exact version** (for example 1.7beta11), read from
  ShadowMount+ itself.
- The FAQ explains what ShadowMount+ 1.7beta8+ changed: its control interface is open to the
  local network by default, and 1.7beta10 stopped closing self-made packages on rest mode.

## 9.3.1

- **The real CPU clock.** Read sensors now measures how fast the CPU actually runs ("CPU clock
  (measured)"): the helper times a short run of simple instructions on each core it may use. The
  number 9.2.1 showed was only the speed the power controller had set, and on top of that the row
  mixed in the game cores' idle level, so at the home screen it read "0.80–3.20 GHz". Measured on a
  PS5 at the home screen, the system cores run about 2.8–3.2 GHz against a 3.2 GHz target. The
  target is still shown as "CPU target clock", now over the same cores, and hovering lists every
  core. The four game cores are reserved for games and can't be measured. The measurement runs
  only when you press Read sensors (about 20 ms per core) and uses no privileged instruction.

## 9.3.0

- **Esc no longer throws you out of full screen.** In Remote Play, Esc is Circle (back in most
  games), and in full screen it also left full screen, so backing out of a menu ended full screen.
  Now a quick Esc in full screen is Circle, and holding Esc leaves full screen. Chrome and Edge get
  the same through the browser's keyboard lock; Safari and Firefox still leave full screen on any
  Esc (Backspace is Circle there).
- **Every device knows who is using Remote Play.** A PS5 plays Remote Play with one device at a
  time. When a phone or another computer is playing a console, the Remote Play page on your other
  devices says so before you start ("starting here ends it there"), each of them gets a short
  note when someone starts, and Connection › Devices shows it as that device's activity.
- **On phones and tablets the Remote Play page is view only.** The on-screen controller now only
  appears in full screen, and the page says so; taps and scrolls on the page never press a button
  on the console. A controller or keyboard connected to the phone or tablet still plays there.

## 9.2.2

- **Remote Play Settings always show.** On a wide window the picture grew taller than the
  screen and Settings opened below it, out of sight, so the button seemed to do nothing. The
  picture now fits the window height and Settings open above it.
- **Picture in picture opens in the Mac app.** When the app's own picture-in-picture window
  didn't open ("Picture in picture did not open"), it now uses the system's picture in picture
  instead: the picture only, and the controller plays while the app is in front.

## 9.2.1

- **Send helper also updates the copy your PS5 starts at boot** (#540, #541). If Payload Manager,
  the WebKit Autoloader or an autoload folder starts ps5upload's helper at every boot, it kept
  starting the old version: Send helper only replaced the copy running in memory, so the "helper
  is older than this app" message came back after every restart. Now, once the new helper
  answers, the app finds the stored copies (Payload Manager's storage, `ps5_autoloader` folders on
  the PS5 and its USB drives, etaHEN's payloads folder) and replaces them under the same name, so
  your boot order stays as it is. It tells you what it updated, and how to update by hand anything
  it couldn't. Only files named like the ps5upload helper are touched. The outdated-helper banner
  now says when the old version came from a stored boot copy.
- **GPU clock and real CPU clocks on the Hardware screen.** Read sensors now also shows the GPU
  clock and each CPU core's clock (the row shows the slowest and fastest core; hover for all
  eight), read from the console's power controller. The old "CPU frequency" row was a fixed
  reference rate (800 MHz on every console), not the CPU's speed, so it is now called "Reference
  clock". The clocks are only read when you press Read sensors, the helper never changes them, and
  if the console's firmware doesn't answer, the rows say so and the helper doesn't ask again until
  it restarts. Tried by others only on firmware 13.20 and 13.60 so far: please report odd numbers.

## 9.2.0

- **Nothing is in beta any more.** Remote Play was still a beta screen, so it only showed once
  "Beta features" was turned on in Settings, which is why people couldn't find it. It is now in
  the sidebar (Console › Remote Play), in More on phones, and behind Play Here in Accounts ›
  Remote Play. The Beta features switch is gone with it, and the "Beta" marks on the direct
  console-to-console copy route and on Stream & install / link installs are removed.
- **Remote Play on phones, redone.**
  - Held upright, the picture sits on top and its controls sit below it instead of on it: Full
    screen, Stop and a ⋯ menu with Stats, Picture in picture, Settings and volume. Nothing is
    squeezed or hidden any more.
  - Turn the phone sideways while playing and it goes full screen; turn it back and the page
    returns. In full screen the only control is a small ⋯ handle at the top.
  - Tapping or double-tapping the picture or the on-screen controller never leaves full screen
    or stops the stream. Back leaves full screen and keeps playing; Stop is in the ⋯ menu.
  - The screen stays awake while you play, the page can't scroll or zoom under your fingers, and
    the on-screen controller has a size and an opacity setting. Create, the touchpad and Options
    sit in a row at the top, as on the controller.
  - Desktop: double-click full screen works again.
  - **Android app:** full screen hides the status and navigation bars (swipe from an edge to see
    them) and holds the phone in landscape; leaving full screen brings both back.
- **The whole Remote Play picture shows on Windows** (#538). The picture was enlarged from its
  top-left corner, cutting off the right and bottom, because Windows drew it through a
  low-latency path that skipped scaling it to the window. It is now drawn like on the other
  systems and always fits its box. New **Picture size** in Remote Play › Settings: Fit (the whole
  picture, the default), Fill (no bars, edges cropped) or Stretch. Devices without a hardware
  video decoder showed no picture at all; they now fall back to the default decoder.
- **The queue runs the whole queue** (#536). Adding a package used to start only that install and
  leave the games queued before it waiting. Now one setting decides: **Start the queue when you add
  something** (on by default) runs the console's whole queue from the top, in order; turned off,
  nothing runs until you press **Start queue**. Adding while the queue runs puts the new item at the
  end. The buttons are named Start queue and Stop queue; the switch is on the queue panel and in
  Settings › Uploads.
- **A damaged .zip can't keep the upload busy for hours.** A zip entry that kept being re-read from
  the start (each re-read decompresses it again) now fails after three tries with a clear message.

## 9.1.0

- **Upload & Install** (was Send to PS5). One drop zone takes everything: packages (installed as
  a game, update or DLC), game folders and dumps, disk images, archives and any other file.
  Installs from a link or from the PS5 and USB drives are a small row in it. **Convert first**
  sends a game, folder or image to Workshop. The note about fake packages is at the top: PS5 fake
  packages do not start on firmware later than 11.60; PS4 fake packages are fine. A failed
  Stream & install says what to check (the PS5 has to reach this computer) and offers Retry via
  upload.
- **Play from the Games grid.** Every installed game's card has Play (or Close while it runs),
  on phones too; the table view has a Play column.
- **Dump this game** is on the game's own page, with its options and progress there. The Manage
  menu and the Dump games view are gone.
- **Clearer Games filters.** "Update available" and "DLC missing" are one chip, **Updates & DLC
  to install** (a newer update or DLC on this computer for a game the PS5 has), and every chip
  says what it counts.
- **The progress bar shows what is happening**: the running job, its percentage, speed and time
  left. Click it for everything running, waiting and just finished, with Cancel and Retry and a
  link to each one's screen. Phones get it as a pill above the tab bar. Helper sends, playlists,
  the app's own update, cheat downloads, moves and queued items now show there too.
- **Notifications** are one feature: the bell (now on phones as well) shows the newest of
  **This app**'s list; the Notifications screen has This app, On the PS5 and Settings. Looking at
  a list marks it read. The bell and messages stay inside the screen on phones.
- **Workshop** is one column. Games are added in one place, and its queue hands installs and
  uploads to Upload & Install's queue instead of repeating its controls.
- **Files: a drop starts right away.** The first drop of a session used to wait for Resume.
- **Settings › Backups** is shorter: grouped by device, repeated copies folded into one row,
  the newest three shown.
- **Windows: Install and restart works** (#533). The update used to go through a hidden
  PowerShell script that security software can block (and that broke on user folders with
  non-English letters), so the app closed and nothing installed. The installer now starts
  directly, with a progress bar and its own error if something goes wrong, and starts the new
  version. On 8.6.1–9.0.1, install this update by hand once (download the setup from the release).
- **Games on a NAS from the phone** (#534). Adding a games folder offers your saved servers
  (NAS, SMB, FTP, SFTP, WebDAV) right away, on Android too: before, a phone with no folder yet
  could only pick one on the phone. Their games show with covers and install from the game's page.
- AVA1 1.0.5 (the protocol library's history in one commit; no code changes).
- README: Remote Play section; credits without license names.
- Translations: every new string in all 21 languages.

## 9.0.1

The first 9.0 release. (9.0.0 was tagged, but its Windows build failed to link the new RAR
helper, so it was never published; 9.0.1 is the same release with that fixed.)

- **Every game on one page.** Installed games and Games on the PS5's drives are no longer views
  of their own. The Games grid shows every game once: your copies, what the PS5 has installed,
  and games found on its drives (a new **On the PS5's drives** filter, and **Never seen played**).
  Open a game for everything about it:
  - **On <console>**: Play or Close game, Uninstall, Hide or Show on the home screen, Fix
    permissions, Backport, Copy to Collection, Suspend and Resume while it runs, and a warning
    when a disk-image game needs ShadowMount+.
  - **On the PS5's drives**: each folder and image of the game, with Mount, Unmount, Edit files,
    Add to home screen, Download, Move, Delete, Convert, Make smaller and the rest.
  - **On this computer**: your copies, as before.
  Files on the PS5 that no game links to yet are one line under the grid. Old links to the
  removed views land on the grid with the matching filter.
- **Accounts, without the duplicates.** Each user is one row: picture (click it to change the
  avatar), name, account ID, and whether it is active. A user and its account slot used to be
  two rows, each with its own name field.
- **Remote Play**
  - **Picture in picture**: the stream in a small window that stays on top while you use other
    apps (desktop app; Chrome and Edge; picture only on Safari). A controller keeps playing in
    the background on Windows and in Chromium browsers; on macOS and Linux, click the small
    window first.
  - A **volume slider** on the picture's bar.
  - With two consoles, the page shows the one selected in the app. The other console's stream
    keeps running and is offered there; Start on this one stops it first.
  - A **setup guide** in Accounts › Remote Play: seven steps from signing in to playing, each
    with its status and the button that fixes it, plus what to do when it still does not work.
- **Send helper means send.** When the PS5 runs an older helper, the banner's **Send helper**
  sends it right there instead of opening Connection, and it waits for the new version to
  answer (the old one used to answer first and count as done).
- **Screenshots download again (#531).** On consoles where /user is /original_user (kstuff with
  ShadowMount, for example), downloads from there were refused; reading it is allowed again.
- **The app fills the window.** Screens no longer sit in a narrow column on a wide monitor;
  long lists of cards flow into more columns. Phones are unchanged.
- **AVA1 1.0.4**, the transfer protocol's first releases as a standalone library: fixes for a
  download retried right as it finished, a manifest that never arrives, and duplicate
  small-file records, plus faster resumes. A transfer cancelled and resumed straight away could
  send everything and then never finish; it now does. A resumed 7z or RAR transfer now reports
  the data it skips.
- **Licenses.** RAR extraction now runs in its own small program (`ps5upload-unrar`) next to the
  engine, so UnRAR's license no longer applies to the rest of the engine. The credits in the
  README say what each project contributes (included, ported, library, fetched, reference),
  and the required notices are in `LICENSES/`. The ShadowMount+ metadata self-healer was
  rewritten from scratch.
- Translations: every new string in all 21 languages, and about 200 strings that were still
  English or used an older wording are translated.

## 8.10.0

- **Games is one grid.** The list and its Everywhere / Installed / On PS5 drives / Your copies
  views are gone: Games is the cover grid that "Your copies" was, plus the games the selected
  PS5 has installed that you have no copy of ("On the PS5 only"). An **Installed** filter sits
  beside Not installed, Update and DLC. Installed games, PS5 drives and Dump games stay under
  Manage.
- **Remote Play** (renamed from Play) keeps playing when you leave its screen: a bar on every
  other screen leads back to it or stops it, and closing or reloading the window keeps the
  session for a minute (setting) to come back to. A dropped connection to the engine
  reconnects by itself, and stopping no longer says "The connection to the engine dropped".
  Two windows can show it; the one you look at takes the picture.
  - Less delay: the picture never queues behind a slow page (it skips ahead instead) and
    sound is sent ahead of the picture.
  - Cleaner sound: it plays at the console's 48 kHz through one steady buffer, late packets
    are put back in order, and a lost one is covered instead of clicking. The buffer is a
    setting (Lowest delay / Balanced / Steady on Wi-Fi).
  - Full screen (double-click or the button; Esc leaves), a toolbar on the picture with stats
    on/off, mute, settings and Stop, and a settings panel: picture, frame rate, sound, how long
    to keep playing, pointer capture, vibration, the on-screen controller and your keys.
  - An on-screen controller on phones and tablets (sticks, D-pad, buttons, touchpad); it hides
    when a controller connects.
- **Send to PS5 says it installs packages.** It opens with its three jobs: Install a package
  (.pkg/.fpkg, streamed or uploaded), Copy a game or files, and Install from a link or a drive.
- **Dumping is built in.** Games → Manage → Dump games copies an installed game (and its DLC)
  to a USB drive or the console with ps5upload's own helper; ps5-app-dumper is no longer
  needed. The game is started for it. A plain copy is the default; decrypting the executables
  (and fake-signed copies for backporting) is an option that says what it risks, for firmware
  up to 13.60. Based on ps5-app-dumper (EchoStretch, slopmaster33) and ps5-self-pager
  (idlesauce).
- **Send to PS5's Upload goes through the queue.** Upload adds the item to the console's
  queue and starts it, like Upload & install always did for a package. Its progress, install,
  mount and result show on its queue row with the rest, and a running queue no longer blocks
  Upload: the new item starts after what is being sent. The Override / Resume question when the
  destination already has files is unchanged.
- **Volumes: Free up space** on each drive opens "What takes space?" for it. Once a drive is
  80% full it is the card's main button.
- **Minion: the running game's Saves.** Home's "Now running" card has Saves beside Close game
  and Cheats, to back up (or restore) that game's save.
- CI: a payload self-test that hangs now fails by name after 4 minutes, with its stacks.

## 8.9.0

- **Games is one list.** Every game shows once, wherever its copies are, and each row names
  the places: Installed, a PS5 drive (ext0, usb0, internal), This computer, or a saved server
  by name, with how many copies are there. Narrow it with Everywhere, Installed, On PS5 drives
  or Your copies. An installed game has Play (or Close game) right on its row.
  - The five tabs are gone. Their tools are under **Manage**: Installed games, Games on the
    PS5's drives, Your copies (folders, servers, organize, clean up, export) and Dump games.
    Old links to the tabs still land there.
  - Play and Close game are now one implementation everywhere. The game page's Play gains what
    Installed games already had: when the console refuses homebrew (0x80940033) it says why,
    and repairs a folder that was sent without execute permission.
- **Dump installed games, decrypted, with ps5-app-dumper.** Under Games → Manage → Dump games:
  unlock the dumper once with the code your TV shows, then dump a game (or a queue of them) to
  a USB drive or the console, start a game for it, and open finished dumps in Files or
  Workshop.
- **Remote Play in the app (beta).** Turn on beta features to get a Play screen that streams
  the console to this computer, with keyboard, controller and touchpad input. Accounts has a
  Play Here button for a console that is set up for Remote Play.
- **Send to PS5 is shorter.**
  - Each queue row shows its steps on one line, "Upload ✓ › Install 62%", or Upload › Mount ›
    Add to Home, with the step that failed or did not take marked.
  - What was found in a source (game details, folder size, the time estimate) and the rarely
    used options (speed limit, files to skip) fold to one line each. The folded line still
    shows the essentials, and says so when files are being skipped.
  - "From a link or an archive" and "Already on the PS5" fold to their headings.
- **Send helper wherever it is missing.** Home's console card, Send to PS5 and every screen
  that needs the helper offer Send helper in place, instead of sending you to Connection.
- **Connection holds Devices and Health Check** as tabs. The sidebar has two fewer entries.
- **Shared Folders: deleting syncs without asking.** Deleting a folder no longer waits for a
  confirmation unless it would empty more than half the drive. Its files go to the other
  side's trash, and the emptied folders go too. Sync now looks at both sides at once, so a
  file deleted on the console with Files syncs straight away. The drive's marker file is hidden
  in Files, with a note on the folder not to move or rename it.
- **Screenshots and clips show their thumbnails** again (they stayed on a placeholder).
- **Smaller things.** Files' "What takes space?" moved into the folder's ⋯ menu. The Remote
  Play account ID field shows the signed-in account's ID. Workshop's compression tiles no longer
  stretch to the tallest one.
- **Minion: Fan, Processes and Clean up are one System section**, with a switch under the
  title like Games. The Rail goes from 9 entries to 7.
- **Security:** Remote Play's key exchange moves to k256 0.14, which drops crypto-bigint 0.5
  (RUSTSEC-2026-0387, timing side channels).
- **AVA1, the transfer protocol, is its own open-source project.** It now lives at
  [github.com/phantomptr/ava1](https://github.com/phantomptr/ava1) (MIT or Apache-2.0), with its
  specification, test vectors, a Rust crate and the C library, so other tools can use it.
  ps5upload builds it from the `third_party/ava1` submodule: clone with
  `git clone --recurse-submodules`, or run `git submodule update --init` in an existing checkout
  (`make` does it for you). Nothing changes on the wire: an 8.9.0 app and an 8.8 helper still
  talk to each other.
  - The benchmark switches are now `AVA1_LANES`, `AVA1_CHUNK`, `AVA1_LANES_FIRST`,
    `AVA1_LOG_SMALL` and `AVA1_TIMING` (they were `PS5UPLOAD_AVA1_*`).

## 8.8.1

- **"Convert…" opens Workshop with the game picked again.** Since 8.7.0, Convert… from Files,
  a game page, a Collection card and the Send as One Image card opened an empty Workshop:
  they still linked to the old Convert screen, and the redirect to Workshop lost the game.
  They go straight to Workshop now, and a test keeps every link off the old screens.
- **The web UI and Docker take .zip, .7z and .rar archives (#529).** Pick an archive on the
  server and it is unpacked on the way to the PS5, as in the desktop app: nothing extra is
  written next to it on the NAS. The web UI used to refuse archives with "isn't available in
  the browser yet".

## 8.8.0

- **XML game patches, without CheatRunner (#527).** Cheats now also takes game patches in the
  PS-Game-Patch `.xml` format (the one GoldHEN, etaHEN and CheatRunner read): 60 fps unlocks,
  resolution and debug-menu patches and the like.
  - Find them in the cheat browser under **PS-Game-Patch**: the latest release of the repo, one
    file per game. They download to `/data/ps5upload/cheats/xml/`, or import your own
    `<TITLE ID>.xml` with Import.
  - Patches you already have for other tools show up too, from `/data/cheatrunner/patches/xml`
    and `xml_prospero`, `/data/elf-arsenal/patches/xml` and `/data/GoldHEN/patches/xml`. The app
    only reads those folders; removing a game's cheats never deletes from them.
  - Each patch in a file is its own switch, off until you turn it on, and turned back on when
    the game starts again. A patch only goes on for the game version and executable it was
    made for; one for another version is marked and refused. Pattern-scan (`mask`) patches
    and `mask_jump32` detours are supported. As with cheats, a patch is written whole or not
    at all, and only into the game's own code.
- **Minion: back up saves to a USB drive (#528).** With a USB drive plugged in, Saves offers
  **Backups on: Internal drive / USB drive**. Backups, the list of them, Restore and Delete
  follow the place you pick, so a stick can carry backups off the console and back; you still
  pick which backup to restore. The save a restore replaces is always kept on the internal
  drive.
- **Tests:** the AVA1 transfer tests no longer fail now and then on a loaded CI runner
  (their 500 ms timeouts were meant for the dead-connection tests only).
- **Tests:** the browser tests follow 8.7.0's new screen names (Activity & Logs, Send to PS5,
  Workshop); four of them were waiting on the old ones.

## 8.7.0

- **A simpler sidebar: 25 screens became 21, and every feature is still there.** Screens that
  did overlapping jobs are now one screen each, named by what you do there. Old links,
  bookmarks, pinned screens and hidden screens carry over by themselves.
  - **Send to PS5** replaces Upload and Install Package. Drop or pick anything (a game folder,
    an image, an archive, a package, any file) and the app works out what to do with it,
    a package's Stream & install included. Below are install from a link or an archive, the
    queue, and the packages already on the PS5 (USB drives and copies put there before, with
    Install all).
  - **Workshop** replaces Convert Games and Game images. Pick a game once; then convert it, or
    use **Look Inside** to browse an image or package and write an edited copy, or (macOS and
    Linux) **Open as a Drive**.
  - **Shared Folders** replaces Network shares and Mesh Drive: your NAS and servers, the shares
    the PS5 uses, and your Mesh Drives on one page.
  - **Accounts** replaces Profile and Remote Play: users, account IDs and avatars, then Remote
    Play's checklist, the sign-in step and the pairing PIN in the order they are done.
  - **Payloads** (was Payloads & processes): Processes and Ports are one **Running** tab.
- **Games opens on one list of every game.** **All** shows each game once, wherever its copies
  are (installed, on the PS5's drives, on this computer), and opens its game page. The other
  views are named by place: **Installed**, **On PS5 Storage**, **On This Computer**.
- **Minion: Games and Library are one Games entry,** with an Installed / On Drives & Shares
  switch.
- **Home:** Upload and Install PKG are one **Send to PS5** tile; the freed tile sends a payload.
- Screen names are Title Case in English (Save Data, Clean Up, Activity & Logs, Bug Report).

## 8.6.1

- **Undo sign-in covers every account slot used.** The copy kept before np-fake-signin now
  also takes a later slot's settings, untouched, when the account moved to another slot since
  the first copy; Undo puts those back too.
- **Restoring a save gives back exactly the save backed up.** A save-details folder that was
  not there at backup time is emptied on restore instead of mixing newer details with the older
  save (the automatic safety backup keeps them).
- **A save's own icon shows for games no longer installed** in Minion's Saves.
- **Download to PS5 from an .lz4 link:** an image that ends before the size its header gives
  is filled out instead of failing after the whole download, and a stream in several parts
  announces the image's full size.
- **"Unpack on the way" switches the folder back and forth again** once the PS5's drives are
  known.

## 8.6.0

- **Minion's Library: one card per game, and a full-screen page for each (#526).** Copies,
  updates, DLC and backports of the same game found on your drives and shares now sit on one
  card with a sharper cover, an Installed mark and Update / DLC / Backport badges. ✕ opens a
  full-screen page with the size, the firmware the game needs next to this PS5's (with a warning
  when it needs a newer one), the SDK it was built with, its formats and where each part was
  found, and Install / Copy to the PS5 / Add to home screen / Show in Files for every part.
  ○ goes back. Disk images are named after their file and use the installed game's icon.
- **Back up and restore a game's save on the console.** Minion has a new **Saves** section:
  pick a user and a game, then **Back up now** (named by date and time; keep as many as you
  like), **Restore** or **Delete**. Restore asks first, refuses while the game is running
  (with a Close game button), backs up the current save as "Before a restore", and puts back
  the system's own file permissions. Backups stay on the PS5 under
  `/data/ps5upload/save-backups/`. Handy before a game's point of no return.
- **○ at Minion's Home leaves at the first press.** It used to need two presses once any
  section had been opened. The Controls screen now shows ○ working too, and points to
  Accessibility › Custom Button Assignments for anyone who wants ✕ and ○ swapped.
- **Uploading from a phone into Minion's Files works again.** A phone never got the Upload
  button; it does now. On the TV, Files has **Upload from a phone**, with a QR code and the
  steps (and a shortcut to Settings when LAN access is off).
- **Download to the PS5 from a link, unpacking `.lz4` on the way.** A link to a game image
  compressed with the `lz4` tool (such as `Game.exfat.lz4`) is unpacked while it downloads, so
  the PS5 receives the ready-to-mount image and nothing is stored on this computer; the PS5 only
  needs room for the unpacked file. The link card shows both sizes, has an **Unpack on the way**
  checkbox (off keeps the `.lz4` as it is) and puts images in the drive's `homebrew` folder
  ShadowMount+ scans; the file only appears there once it is complete. A download that has to
  start over downloads again but doesn't resend what the PS5 already has. Folder archives
  (`.tar.lz4`) are refused with an explanation.
- **Payload Manager: add payloads from this computer or the catalogue.** The Payload Manager
  tab can store an `.elf`/`.bin` picked on this computer (in the web UI too) or a downloaded
  catalogue payload, which it then offers to update. A payload you stored by hand whose name
  matches a catalogue download gets **Replace with** the catalogue's release.
- **Signing in from Profile can be undone, and says what it can do to the console.** The
  np-fake-signin payload copies a template account's PlayStation Network settings (a 1983 birth
  date, the offline-adult flag off) onto yours, and some consoles then ask to "Temporarily
  Disable PS5 Console Restrictions" before every game. The helper now keeps a copy on the PS5 of
  every setting and file np-fake-signin changes before it runs, and **Undo sign-in** on Profile
  puts them back (restart afterwards). The confirmation names the side effect. An account signed in
  before this version has no copy; Profile recognises it and says where Sony's console
  restrictions are lifted.
- **Connection says where Send payload went.** Sending kstuff, etaHEN or any other payload
  moved to Payloads & processes → Send payload; Connection now shows a line and an **Open Send
  payload** button for it, and the README/FAQ say Send helper where they meant the helper.
- **HyperHEN's built-in ShadowMount+ is recognised more reliably.** Besides its process name, the
  app now reads HyperHEN's own "automount ready" marker, so Mount for compressed images, Play
  on disc-image titles and the setup wizard stop treating a working ShadowMount+ as missing.
- **Check source opens several files at once when converting a game folder.** The step reads
  the start of every file to find executables that need repair; on a big game on Windows that
  took many minutes one file at a time. It now keeps several opens in flight and still shows
  progress and honours Stop.
- **Upload says when the file is a payload.** Picking an `.elf` now explains that uploading only
  copies it (ShadowMount+ picks up game folders and images, never an `.elf`) and offers Send
  payload, which runs it.
- **A slow upload says what holds it back, not only when it is the network.** When an upload
  runs far below the speed test for half a minute, Upload now names the cause the engine
  measured: reading the source on this computer (USB/hard drive, NAS, archive unpacking), the
  PS5's drive or its file writing (many small files), or the upload speed limit you set.

## 8.5.1

- **Packages with Windows bookkeeping folders convert to game images again (#523, thanks
  frzzyone).** An empty `System Volume Information` folder made the read-back check fail after
  compression. Package sources now omit the same OS junk as game folders and image readers,
  while keeping real empty game folders and the original package's file offsets.
- **Sidebar sections make more sense.** Games & content comes first, then Files & storage;
  **Console** holds the console, its payloads and processes, its profile and Remote Play;
  **Connect** holds Connection, Devices and the Health Check; **Diagnostics** holds Activity &
  logs, Notifications and Shell; **App** holds Settings and Help. "Edit image on this computer"
  is now **Game images**.
- **Hundreds of untranslated labels translated** in every language, Mesh Drive among them, and
  a few wrong ones fixed (Chinese "running" read as jogging). Persian is now checked like the
  other languages.

## 8.5.0

- **A shorter sidebar.** Screens that belong together now live together; every old link still
  opens the right place.
  - **Games** has three tabs: On this PS5, Everything (the former Collection: every game on
    your drives, NAS and consoles) and Files. Game Activity's play time moved into Games: a
    "Recently played" sort, and each game's page says how long it was played.
  - **Payloads & processes** holds the payload catalogue and sender, what runs on the PS5 and
    which ports are open (the former Processes & ports).
  - **Files** takes in Search (a search box over all drives), Disk usage ("What takes space?"
    on any folder or drive) and Console snapshots ("Snapshot…" on any file or folder, several
    at once too).
  - **Console** checks for firmware spoofing on its own card, in plain words: spoofed, not
    spoofed or can't tell, and what to do.
  - **Shell** moved to Diagnostics. **Servers** is now **Network shares**.
  - **Activity & logs** holds Tasks, Logs and the Audit log; **Help** holds the FAQ, About and
    What's new. After an update Home says so for a few days, with a link to what's new.
- **A pinned screen shows once.** Pinning a screen moves it to Pinned instead of listing it
  twice.
- **Home greets the console's signed-in user** by name, with their picture.
- **Coffee or tokens** got a warmer button.
- **The fan target shows what the console keeps (#522).** Opening Console › Hardware again put
  the slider back at 65 °C, which looked like the setting had been lost (the console kept it).
  It now starts at the target the console holds; a target changed from another device or the
  console's own Fan page replaces "Set to …" here; after applying, the slider follows the
  console again.
- **The ShadowMount+ metadata poll slider no longer jumps while it is held** (a refresh moved
  it under the finger).
- **OS reads as the system software.** It showed the kernel's own "FreeBSD 0.0-prototype" (the
  same on every PS5); it now says "PS5 system software 13.60", the kernel's answer on hover.
- **Power telemetry never takes the Hardware screen down** when a field is missing.
- **Devices names every app that uses the console.** A phone or computer that only checked the
  console's status (without opening Devices or Mesh Drive) never said who it was, and showed as
  "PS5Upload (older version)". Every new connection now introduces itself.

## 8.4.0

- **Games copied from a mounted NAS share no longer arrive with made-up names.** A Samba
  share mounted by the OS (a Windows mapped drive, a share mounted in Finder) shows files whose
  real names hold `:` `?` `*` as `C69YSY~1.TXT`; copied that way a game does not start. Uploads
  and Convert now stop on such a folder and say to copy it over SFTP/FTP instead (the app's own
  SMB connections already did since 7.5.3).
- **Bug reports from an iPhone say iOS.** They were filed as macOS (an iPhone's browser says
  "like Mac OS X").
- **Convert queue: add and change games while it runs (#518).** Games can be added at any
  time, and each waiting game has an options button to change what it becomes (package, game
  image, folder) and what happens after (keep, install, upload).
- **Each console remembers its screen (#518).** Switching console tabs goes back to the screen
  you last used with that console, across restarts.
- **Installed Apps: a failed uninstall says so.** It showed under "Couldn't read installed apps"
  with advice about installs (Sony's 0x80B2 codes). Uninstall and hide/show failures now have
  their own message, and a refused uninstall says to close the game or remove it from the PS5's
  Settings → Storage.
- **Activity says why a job failed in words.** A queue that failed because the PS5 was not
  answering showed `ava1_unreachable`; it now reads "The PS5 could not be reached…".
- **Convert explains an LZ4 image that saved nothing.** A game whose files are already
  compressed came out at 101% with no word why; the result now says LZ4 found nothing to
  compress and the image works as usual.

## 8.3.0

### Updates install and restart, every time

- **"Install and restart" no longer freezes the app (macOS, and the same code on Windows and
  Linux).** Quitting waited on its clean-up with no limit; when that clean-up could not finish,
  the app sat "not responding" and the update waited for it. Quitting now gives the clean-up a
  few seconds, then stops the engine itself and exits. The update also closes an app that still
  has not quit after 30 seconds, instead of opening the old one again.
- **"Downloading…" no longer sticks after the download finished.** The app waited for Finder to
  show the Downloads folder before it said the download was done, and Finder can take as long as
  it likes (half an hour with the screen locked, measured). A copy that installs updates itself
  no longer opens the folder at all, and on Windows no longer starts the setup on its own next
  to **Install and restart**.

### Keep running in the system tray (#516)

- **Settings → Window → System tray**: close or minimize to the tray on Windows and Linux; on
  macOS, keep running in the menu bar when the window is closed (the Dock icon hides too). The
  tray icon brings the window back and has **Quit**. Transfers and Mesh Drive keep going.

### Pop-ups on iPhone and Android (#517)

- Menus that open near the bottom of a short screen (a phone held sideways) now fit the room
  there is and scroll, instead of keeping a minimum height that ran past the edge. Checked on
  every page in the browser engine iOS uses, upright and sideways.

## 8.2.0

### Mesh Drive when a console sleeps or is off

- **A console going to rest mode mid-sync no longer hangs the sync.** The copy in flight waited
  for the console forever, holding every drive behind it, and each file it gave up on counted as
  failing (three times and it sat out for ten minutes after the wake). The sync now stops within
  about a minute, keeps what it copied, and blames no file.
- **It says what's wrong, not "Problem".** A folder shows **Console asleep**, **Helper not
  running** (just woke, the helper does not survive rest) or **Console away** (off, other
  network), since when, and that changes made here are kept. **Wake console** and **Send helper**
  are on the card.
- **Back within a round.** A sleeping console is checked over the network each round; when it
  wakes, syncing resumes in about half a minute instead of after a growing wait. A console that is
  away is not asked again and again by every folder (each ask used to cost seconds).
- **Your folders, even with the console asleep.** The Mesh Drive page lists this device's folders
  and their state when the selected console cannot be reached.
- **Much faster uploads of many files.** New and changed files go up in batches instead of one job
  each: 520 files took 25 s instead of about four minutes in a test on a PS5.

### Pop-ups stay on screen on phones

- **Notifications open fully on Android and iPhone.** The panel from the bell in More grew off
  the left edge of the screen; it now slides back to fit, and on a short or landscape screen it
  scrolls instead of running off the bottom.
- **Menus open the way they fit.** The Browse ▾ menu, the Files recent-folders list and the
  console picker move back on screen and open upwards when there is no room below (above the
  tab bar on a phone). The ⋯ menus no longer open under the top bar in landscape.
- **Dialogs scroll on short screens.** Confirmations, the "already on your PS5" question and
  the file-conflict question now scroll in landscape instead of being cut off top and bottom.

## 8.1.1

### Smoother syncing between devices

- **No more "settings arrived — reload" prompts.** A setting changed on another device now
  applies at once. Before, the running app kept the old value, and on the next start it could
  write it back and sync it out again, so two devices traded the same setting back and forth
  (and you saw the prompt again and again). The startup copy from settings.json now only fills in
  settings the app has never stored.
- **Sync now no longer fails now and then.** A drive password saved by another version could make
  the whole drive list unreadable for a moment ("missing field"). Fields this version does not know
  are now tolerated.

### Mesh Drive

- **No more repeated copies.** After a file synced, the next pass could see it as changed again
  and copy or compare it once more (a big file twice). The agreed state is now taken from a fresh
  listing at the end of a pass.
- **Saving a file while it uploads** no longer turns your newest edit into a conflict copy: it is
  simply sent again on the next pass.
- **Linked consoles:** a passing network error reading the link's record stops that pass instead of
  starting over (which re-hashed everything and could bring deleted files back); the record now
  lives in the trash folder, where older versions never sync it; nothing is re-listed on either
  console while nothing changed; one console's lock is no longer left held for 10 minutes when the
  other console's was lost; "Let the deletes through" is used only by a pass that ran; a console
  that was unlinked can be linked again (to the copy it kept).
- **Failover** waits for a second missed reply before syncing through a linked console, and never
  does so for a paused folder.
- **Conflicts** from devices whose names have brackets ("Bob (PC)") are listed and settled like
  any other; odd file names no longer break the list.
- **Phones:** the ⋯ menu stays on screen (and above the tab bar), and a drive's buttons fit on one
  line.

## 8.1.0

### Mesh Drive across consoles

- **Consoles are the masters of their circles.** A drive lives on a console, which keeps its home
  folder, its devices and their reports; devices sync only through a console, never with each
  other, and a device can use several consoles.
- **Link a drive with another console** (the drive's ⋯ menu › **Link to another console…**):
  pick a console from your list and a home folder on it. That console gets its own copy and
  becomes the drive's master for the devices that sync through it; a computer or Docker in the
  drive keeps the two consoles the same, the files going straight from console to console. Each
  console holds a drive once, so links form a tree and a change never comes back around.
- **Away is fine.** A device whose console is off syncs through a linked one (a separate record of
  what agreed with which console, so nothing is deleted on the switch), and a console that was off
  catches up when it is back. **Unlink** leaves each console with its copy as a drive of its own.
- **Linked consoles on the drive card:** each with its state, how many devices sync through it,
  when it last synced and which device carried it.

### Conflicts

- **Settle conflicts** on the drive card lists every conflict copy beside the file it is a copy of
  (who made it, sizes and times) with one choice each: **Keep the original**, **Keep the copy** or
  **Keep both** (the copy gets a name of its own). It is settled on the console and every device
  and linked console follows; what goes is moved to the drive's trash for 30 days.

### Also in this release

- **No red "cannot reach its engine" flash at launch (#515).** On Windows the engine can take a
  few seconds to start, and the app showed the error banner until it answered. The app now waits
  up to 20 seconds for a starting engine before calling it down; a real start failure or crash
  still shows at once.
- **Restart engine in Settings.** Settings › Engine has a **Restart engine** button (desktop app)
  to stop and start this computer's engine without closing the app.
- **Devices and Mesh Drive say when the engine is too old** (an engine elsewhere, such as an older
  Docker container) instead of showing "request failed (404)".

### Mesh Drive, reworked

- **Making a drive is guided.** Nothing is picked for you any more: name the drive, then either make a new folder on the console (you choose where
  and its name) or pick one that is already there, and pick the folder on this device. Every
  choice is checked as you make it (a name that is taken, a folder inside another drive, a file
  instead of a folder, the app's own data folder) and Create stays off until both are usable.
- **No more "let in" step.** Joining used to wait for a device already in the drive to approve
  it, which locked everyone out once that device was gone. Now any device joins from the Mesh Drive page. To
  keep others out, give the drive a **password** (when you make it, or later from its ⋯ menu); a
  device joining types it once. Only a salted Argon2id hash is kept on the console, and any
  device in the drive, or anyone who knows the password, can change or remove it.
- **Every device in the drive, as the console sees it.** Each device's engine reports to the
  console after a pass: its state, how many files and how much it holds, its app version, and when
  it last synced. The drive card lists them all with who is online, so you see who is in the
  drive and how each is doing from any device; a device that is gone can be removed by any other.
- **Rename a device from the drive's list** (or in Devices): the console keeps the name, so every
  device shows it at once. Each device has its kind's icon: a phone, Docker or a computer.
- **What you'd want to know about the folder:** files, total size, conflict copies, free space on
  the console, live progress (file 12 of 40 and its name), and files that were left out and why.
- **Open folder** opens this device's copy in Finder or Explorer (desktop app); **Open on
  console** opens the drive's home in Files. Files lists every Mesh Drive next to `/data` and the
  USB drives in its **Drives** row, as a shortcut to its folder on the console.
- **Steadier syncing.** A pass skips re-reading the console's folder when nothing changed (until
  two minutes pass); waits while a game installs; rests a file that keeps failing for ten minutes
  instead of retrying it every pass; leaves out names this device cannot store (Windows) and names
  that differ only in case (macOS, Windows); never overwrites a file you saved while it was being
  synced; keeps both copies when the same file is trashed twice in a day or conflicts twice in a
  minute; ignores a half-finished upload's `.ava-part`; and holds the drive's lock for however long
  one big file takes. A drive deleted from another device stops syncing here by itself and frees
  the folder.
- **Console locks follow a clock that never jumps**, so setting the console's date no longer
  frees (or keeps) a lock early.

### Several devices

- **The same PS5 from two devices is one console, not two.** Connecting from a second device no
  longer adds a duplicate to the console list.
- **Settings and the console list sync with a CRDT** (a last-writer-wins map with hybrid logical
  clocks): the newest change wins on every device whichever syncs first, a removal stays removed,
  and a change made on one device never undoes another's. A device's set-up from before it shared
  takes what your other devices already agreed on instead of overwriting it.
- **Settings backups.** The app backs up its settings once a day, and before a sync from your
  other devices or a restore changes several at once. The engine keeps the last 14 (in Docker, in
  the container's data volume, so the web UI's backups outlive the browser); each console you use
  keeps every app's latest, so a wiped device gets its set-up back from there. **Settings ›
  Backup** lists both, with **Back up now** and **Restore**; a restore keeps a copy of what it
  replaces first.
- Downloads to a NAS: replacing a file on the server is safe even when the server cannot rename
  over a file (the old one comes back if the swap fails).
- **More devices from one address.** The console allowed 12 connections per IP address, which
  about three engines fill; a computer running the app and a Docker engine (Docker Desktop shows
  every container as the host) could be refused with "too many connections from this address".
  Now 24.
- **Mesh Drive refuses a whole disk, a phone's whole storage or a home folder** (and the console's
  `/data` or a whole USB drive) as a drive's folder: everything on it would be synced.
- Check for updates has its own icon; a **Reload page** button sits in the top bar (on a phone,
  in More).

## 8.0.0

Several devices, one PS5. Your computers, phones and Docker setup can now all use the same console
at once, see what the others are doing, and stay out of each other's way. Send the helper from
this version once; every device then connects to it.

- **No more pairing codes.** Any device on your network that reaches the helper connects, and the
  console remembers it. Devices paired before keep working. (Anyone on your network could already
  send the helper and get in, so the code protected nothing.) If you want the old behaviour, turn
  on **Ask before a new device can connect** in **Devices**: a new device then needs the code on
  the TV, or a connected device to let it in.
- **Devices.** A new screen lists every phone, computer and Docker setup that uses the console:
  online or last seen, its app version, and what it is doing right now. Rename, remove or block
  any of them, and choose how long a device that stopped coming stays on the list (never, 30, 90
  or 180 days). The list is kept on the console, so every device sees the same one. The footer
  shows how many other devices are connected and what they are doing.
- **No surprises from other devices.**
  - Sending the helper asks first when another device is busy on the console, and every device is
    told before the helper restarts.
  - An app older than the console's helper no longer offers to replace it; it asks you to update
    the app instead, since sending it would downgrade the helper for everyone.
  - Rest mode and restart say which devices are in the middle of something.
  - A package install waits its turn while another device is installing: a PS5 installs one at a
    time.
  - An upload into a folder another device is writing into says so.
  - A blocked device is told it is blocked instead of "pairing is closed".
- **Your set-up follows you.** The console list and the settings that describe how you use
  PS5Upload (sidebar pins, upload, install, convert and link settings, saved searches and more)
  are shared through each console, so a new phone or computer gets your consoles and set-up the
  first time it connects. Theme, language, text size, where files are saved and the bandwidth cap
  stay per device.
- **Mesh Drive.** A folder kept the same on your computers, phones and Docker, with its home in a
  folder on the console. Create one, pick a folder on each device that should keep a copy, and a
  device already in lets the new one in. Every device syncs with the console every half minute
  while the helper runs (Docker keeps going with no app open), so a file added anywhere reaches
  everyone.
  - A file changed in two places at once keeps both copies, one renamed "(conflict from …)".
  - Deleted files go to a trash folder for 30 days, and deleting many files at once waits for you
    to confirm.
  - A folder that goes missing (an unplugged drive) is treated as offline, never as "everything
    was deleted".
- **Download straight to your NAS.** In Files, a file or folder's menu now offers **Download to
  <server>** for each saved server (SMB share, FTP, FTPS, SFTP or WebDAV): pick a folder on it and
  the download goes there instead of to this computer. Handy with the Docker web UI running on
  the NAS. The engine passes each file through on its way, so it needs room for the largest
  single file, not the whole download; a file already there is replaced, and an interrupted copy
  never leaves a half file under the real name.
- **Docker:** the web UI warns when `/data` is not kept by the host, since every update would then
  make the container a new device.

## 7.5.3

- **Android: bug reports and exports no longer leave a 0-byte file.** The save dialog created an
  empty file where you pointed it, while the real file went to Downloads, so the report looked
  empty. Bug reports, logs, settings and other exports now go straight to **Downloads** (the
  report screen shows the exact name), with no dialog and no empty file. Every report save is
  now written to the app log with where it went and its size, and a report that comes out empty
  says so instead of looking saved.
- **The web UI keeps the screen on during transfers.** In a browser (Docker), the page now holds
  the screen on while an upload, download or install runs, so a laptop or phone does not sleep
  and stop the tab that drives the queue, and Settings offers **Keep screen on** there too. The
  desktop apps already kept the computer awake, the phone apps the screen, and every platform
  can keep the PS5 awake (Settings › Uploads).
- **Docker: settings follow you between browsers.** In the self-hosted web UI, pinned and hidden
  tabs, upload, install, convert and link settings, the save path, beta features and a few facts
  about each console (helper stopped on purpose, Minion off) are now kept in the container, so
  every browser and device sees the same set-up. Pinned tabs update in an open page as soon as
  another browser changes them. Theme, language, text size and which console is on screen stay
  per device. The desktop and phone apps are unchanged.
- **Minion notices a USB drive.** Plug a USB stick into the PS5 with Minion open and Home offers
  **Find games on it** (Library scans it for packages, game folders and images to install or
  copy) or **Open in Files**: a PS5-only workflow with no computer.
- **Clean up points at the biggest wins.** Clean up now also counts the installed games and apps
  never seen running and opens Installed Apps on exactly that list, where each can be
  uninstalled. Home shows a **Clean up** card when one of the PS5's drives is nearly full (under
  10% or 20 GB free).
- **Extracting on the PS5, made easier.** A `.zip`, `.7z` or `.rar` on the console now has an
  **Extract** button right on its row in Files (it was only in the menu before). The dialog can
  **delete the archive afterwards** (only when every file came out), warns when the drive has
  less room than the archive itself, and the finished notice opens the new folder and says
  what to do next: install the packages inside, or register the game folder. Minion's Extract
  can delete the archive afterwards too.
- **An iOS source for AltStore, SideStore and Feather.** Add
  `https://github.com/phantomptr/ps5upload/releases/latest/download/altstore.json` as a source
  and the iPhone app updates from there; it always names the newest full release (#512).
- **Install and restart.** After an update downloads on Windows, macOS or a Linux AppImage, one
  button installs it and opens the new version: the app closes, the update goes in (the Windows
  installer runs silently), and PS5Upload starts again. If anything goes wrong, the old version
  starts instead. A `.deb` / `.rpm` install still shows the one command to run; phones are
  unchanged. New in Settings › Updates, off by default: **Install updates automatically**, which
  waits until nothing is transferring before it restarts the app (#513).
- **A NAS that renames files no longer breaks games.** A Samba share (most Linux NAS boxes)
  shows a file whose name Windows cannot hold, with a `:` or `?` in it or a trailing dot, under
  a made-up short name like `C69YSY~1.TXT`. Uploading or converting a game folder from such a
  share copied those made-up names, and the game would not start. Such a folder is now refused
  before anything is sent, naming a renamed file, with the fix: add the server over SFTP or FTP,
  which keep the real names.
- **A display error no longer fails an install.** On Android a stream install could end in
  "Didn't finish … (React #185)" while the transfer itself was fine: a screen stuck in a redraw
  loop made the queue's next progress write throw, and the queue took that for a failed
  transfer. The write has already happened when that error comes, so it is now logged (with the
  details a bug report needs to find the screen) and the install carries on.

## 7.5.2

- **Uploads wake a sleeping PS5.** When an upload is waiting for a PS5 in rest mode, the app now
  sends it a wake signal, re-sends the helper once it is up, and carries on. Only for a console
  with wake set up on the Connection screen; turn it off under Settings › Uploads ("Wake the PS5
  for a waiting upload").
- **Convert reads big Sony-compressed packages.** Some large PS5 packages (Astro Bot, for one)
  failed in Convert with "the package's inner image uses a layout this reader does not know".
  Their layout table marks stretches with no stored data, 256 KiB each, and the reader took
  them for blocks, so every offset after the first one was wrong. It now steps over them: Astro
  Bot's 166,714 files open in seconds and read back correctly.
- **Save backups skip the console's own folders.** The PS5 lists its empty `sce_backup`
  folders among the saves, and automatic backups saved each one as an empty zip (one of them
  twice, since PS4 and PS5 both have one). Only games' saves are backed up now.
- **Where to get the PPR patch for fake packages.** Installing a fake package needs
  `a53_ppr_install_fast.elf`, which has no published download, so the payload catalogue cannot
  offer it. Install Package and the catalogue now link its source, drakmor/ppr-patch.
- **Start all no longer spins on a sleeping PS5.** With two or more uploads queued for a console
  in rest mode, Start all restarted that console over and over without end. The uploads now wait
  for the wake.

## 7.5.1

- **Security scan clean-up.** Every finding of the new code scan was reviewed. A damaged game
  image can no longer make the converter reserve a huge buffer before reading it. Every GitHub
  Action the builds use is pinned to an exact commit, and the scan now skips tests, examples and
  developer tools, which never ship. The rest (the engine opening files you choose, and fixed
  protocol constants) are by design and were closed with the reason recorded. So they stay
  fixed: the PR gate now fails on any workflow action not pinned to a commit, a CodeQL gate fails
  any change that leaves a new open alert, and the release script refuses to tag while one is open.

## 7.5.0

- **A new look.** PS5Upload has a new logo: a PS5 Pro drawn in black and white, with the name set
  in Titan One. It is the app icon on every platform (macOS, Windows, Linux, Android, iPhone),
  the in-app logo, the PS5 home-screen tile for Minion (it updates the next time the helper is
  sent), the website and its screenshots, and the README. The masters and every image are in
  `branding/`.

## 7.4.4

- **Save backups that run on their own.** Automatic save backups now run in the engine, so the
  Docker web UI has them too, around the clock with no browser open (the desktop app backs up
  while it runs, as before). Choose a folder (in Docker, one in a mounted volume such as
  `/data/save-backups`) and how many versions to keep. Each game's page lists its backups under
  Saves with a Restore button: the save on the PS5 is backed up first, so a restore can be undone.
  Settings from the desktop app's earlier automatic backups carry over.
- **Make room for a game.** Clean up → Make room: say how much space you need and on which PS5
  drive, and it proposes what to clear: leftovers first, then games that can move to another PS5
  drive, then games your Collection has a copy of to install again. Nothing without a copy is ever
  suggested for deletion, and every step is listed before anything happens. It is also offered
  when an install or send is short of space.
- **Diagnose slow transfers.** Health → Diagnose slow transfers checks how the PS5 and this
  computer are connected and lists what slows uploads down, with the fix: Wi-Fi on either side, a
  VPN, a cable stuck at 100 Mb/s, replies that slow down while sending, a packet size (MTU)
  mismatch, a Docker bridge network, other transfers or a speed limit in the app, and whether the
  network or the PS5's drive is the slow side. What it cannot measure, it says. The Upload screen
  offers it when an upload runs far below what your connection managed.
- **Send to PS5 from Android's share menu.** Share a download link or a package (or a ZIP, 7z or
  RAR) to PS5Upload and it asks "Send to <console>?". A package in your phone's storage installs
  from where it is; one only the sharing app can read (Drive, Telegram) is copied in first, up to
  2 GB.
- **Open with PS5Upload.** `.pkg` and `.fpkg` files open in the desktop app (double-click on Windows
  and Linux, Open With on macOS, where Apple's Installer stays the default), which asks before it
  installs.
- **Windows signing, ready to switch on.** The release can sign the Windows app, installer and
  engine with Azure Artifact Signing once its account is set up; until then nothing changes.
- **Less empty space on wide windows.** On Convert, Build & install moves under whichever column
  is shorter, so the options no longer leave a tall empty gap beside them. Console cards stack at
  their own height, Home shows Notifications under the console status, and Settings no longer has
  hollow half-width cards.
- **Fixed: the web UI's shared console list** could be emptied if the engine ever answered with
  something other than the list; now only a proper answer can change it.
- **Screenshots toolbar** (thanks @tanner02): Download and Delete sit beside Refresh, and the
  controls wrap under the description on a narrow window instead of squeezing it.

## 7.4.3

- **Check for updates from anywhere.** A button in the top bar (desktop and tablet) shows your
  version and checks GitHub when you press it: it says when you are up to date, or the update bar
  appears. With an update waiting it lights up and opens Settings → Updates. On a phone the
  version at the foot of More is the same button, and "Check for updates" is in the command
  palette (Cmd/Ctrl+K). The web UI updates with its engine, so it has no button.

## 7.4.2

- **Web UI and Docker: every browser sees the same consoles.** The consoles you add in the web
  UI (names, addresses, order, notes and Wake keys) are now kept by the engine in `/data`, not
  in the browser, so opening the container from another computer shows the same list. A change
  in one browser reaches the others within about 30 seconds, and two people editing at once both
  keep their change. The first browser to open 7.4.2 hands over the consoles it had saved. Which
  console is selected, theme, language and text size stay per browser. The desktop and mobile
  apps are unchanged.
- **Fixed: a second browser could make the engine forget what it read from your consoles.** A
  browser with an empty console list told the engine to drop its saved reads of every other
  console (used by the game pages); with one shared list that can't happen.
- **"Didn't finish" with "Minified React error #185".** The queue now says the app's display hit
  an error and that the transfer may have finished, and logs the details for a bug report so the
  cause can be found.

## 7.4.1

- Dependency updates: Tauri 2.12.5, Tauri CLI 2.12.4, Vite 8.3.5, lucide-react 1.61.0 and
  crc32fast 1.5.3.
- The new security scan no longer flags the Wake screen's made-up sample key, and a test no
  longer trips the repository's old-port check.

## 7.4.0

- **Security scanning on every change.** Every pull request now runs a security scan: known
  vulnerable Rust and npm dependencies (cargo audit, npm audit) and secrets anywhere in the git
  history (gitleaks); `make security` runs the same scan locally. CodeQL checks our Rust,
  TypeScript, Python and workflow code on every change and weekly. Every release file is
  scanned with ClamAV before it is published, and gets a GitHub build attestation you can verify
  with `gh attestation verify <file> -R phantomptr/ps5upload` (FAQ: anti-virus).
- **Dependency fixes.** crypto-bigint 0.7.7 (constant-time fixes, RUSTSEC-2026-0387), zod 4.6.7
  (memory exhaustion on oversized input, development tooling only), chacha20 0.10.2 (the yanked
  0.10.1 replaced). Third-party CI actions are pinned to exact commits, and Dependabot waits
  three days before proposing a new release.
- **Smaller Android download, 32-bit phones get their own APK.** The Android app is now built
  per processor: `PS5Upload-<ver>-android.apk` for 64-bit phones and tablets (nearly all of
  them), `PS5Upload-<ver>-android-armv7.apk` for older 32-bit ones, and release builds leave out
  debug symbols. The 64-bit download drops from about 115 MB to about 40 MB. A 32-bit phone that
  updates from inside the app is offered the 64-bit APK once ("App not installed"); download
  the armv7 APK from the Releases page instead.
- **Installed games in the command palette.** Cmd/Ctrl+K finds every game installed on your
  saved consoles, not only the ones in Collection, and says which console has it.
- The Wake screen's sample keys are plain made-up values.

## 7.3.1

- **Drag files and folders between Files and your computer.** In the desktop app, drag files or
  folders (or everything you selected) out of Files onto the desktop, Finder, Explorer or your
  Linux file manager to copy them to this computer; drag them in from there to copy them into the
  open folder. Hold Alt (⌥ Option on a Mac) while dragging to move them into a folder on the PS5
  instead. One drag fetches up to 4 GB; right-click → Download is for more. In the browser web UI,
  files dropped on Files go up to the PS5 too.
- **Minion: network access and Remove.** Settings → PS5Upload Minion can now let other devices on
  your network open Minion (with its address and an Open here button), and has a Remove button: it
  turns Minion off and deletes what it keeps on the PS5 (its Files favourites and recent folders,
  its game Library cache, its controller log). Saved network shares, cheats and backups stay; the
  PC app uses them too.
- **Minion stays off.** Off was already kept by the PS5 across helper restarts. Now, if the PS5
  loses Minion's settings (its PS5Upload folder was wiped), the next connection from a computer
  that turned Minion off turns it off again instead of letting it come back.
- **iPad and Android tablets.** A tablet held upright starts with the icon rail instead of the
  full sidebar, so screens keep their width, and buttons that only appeared on mouse hover (the
  sidebar's pin and hide, notification and payload actions) can be tapped on a touch screen.
- **More links between screens.** An "installed" notification opens the game's page. Game
  Activity, Saves and Processes link each game to its page, and the game page's "Back up /
  restore in Saves" opens Saves on that game. The game page can show the game's folder in Files
  and search its files. "Not enough space" messages offer Clean up. Uninstalling a game installed
  from a package warns when your Collection has no copy of it.
- Faster CI: test shards balanced by measured time, fuzzers run side by side, fewer queued jobs.

## 7.3.0

- **Convert from Collection.** Every game in Collection has a menu with Convert…, and the game
  page has a Convert… button. It picks the best copy you have (a folder first, then an image,
  then an archive) and opens Convert with it filled in.
- **Cheats from the game page.** When a game has no cheats on the PS5 yet, its Cheats tab now
  has a button that opens Cheats with that game already selected, ready to download.
- **More from each game in Collection.** The ⋯ menu on a game now also installs a newer update
  or missing DLC the PS5 lacks, opens its cheats, backports it when it is installed, and
  checks its copies. Cards show when the cheat repositories have cheats for a game, how long it
  has been played, and when it asks for newer firmware than the PS5 has.
- **Select several games.** Select in Collection picks games, then sends them to one or more
  PS5s at once (each gets only what it lacks), queues them in Convert, or checks their copies.
- **Check a copy.** A game's page can check any copy end to end: a debug package against its own
  digests, an archive's checksums, every file of a folder or image. It finds a copy that is
  damaged or cut short before you send it.
- **Save space.** The new "Could be smaller" filter lists big PS5 game folders and plain images,
  and queues them all in Convert as compressed images (.ffpfsc).
- New filters and sort: Has cheats, Needs newer firmware, and Recently played.
- **Ready to play knows your Collection.** Installed games show "In Collection", or the newer
  update this computer has, and the ⋯ menu installs it or missing DLC. A game the PS5 runs from
  a folder or image can be copied into the Collection.
- **Game files: Convert, Make it smaller, Copy to Collection.** A game folder or image on the
  PS5 can be converted where it is (a compressed image replaces it and frees the difference),
  or downloaded into the Collection. A folder of a game the PS5 also has installed is marked
  "Also installed".
- **Game page: what to do next.** A line at the top says where the game is (copies here, how
  many PS5s have it) and offers the one useful step: install the newer update, send it, add
  missing DLC, or make the copy smaller. Its builds in Convert are listed, with Install.

## 7.2.0

- **PS5Upload on iPhone.** Every release now includes an iPhone app (`PS5Upload-7.2.0-ios-unsigned.ipa`):
  the same app as on Android, with the engine built in. It is not on the App Store, so you install
  it yourself with AltStore or Sideloadly and an Apple ID (a free one works, no jailbreak). The
  FAQ walks through both. Put games in the app's folder with the Files app, keep the app open
  while it sends, and tell us how it goes: it is new and has had little testing on real iPhones.
- **Text size on the console page (#505).** PS5Upload Minion's Settings has a Text size row
  (75% to 130%), kept per screen so the TV and a computer browser can each have their own.
  Update the helper for this one.
- **Converting a big game shows its progress from the start.** On a very large game the
  "Check source" step could sit for many minutes with nothing moving; it now shows how far it is,
  and Stop works there too.

## 7.1.20

- **Covers stay while the helper is down.** When the helper was not running (or the console was in
  rest mode), every cover asked for in that moment was remembered as "no artwork" for 15 minutes.
  Only a real "not there" answer from the console is remembered now.
- **Stopping a folder upload early works.** Cancelling while a big folder was still being counted
  used to be ignored, and the whole folder uploaded anyway. The cancel is kept and the upload ends
  as cancelled.
- **Big libraries list in full.** A console with more than 256 titles (or app folders) had the rest
  cut off, and the game pages then showed them as not installed. Every page is read now; the
  Collection's console view also no longer reports every game as not installed when a folder
  listing fails or is cut short.
- **Folder uploads report what was skipped.** A folder upload with "skip existing" showed 0 skipped
  files and the full file count as sent; it now reports what the console already had, like a
  single-file upload.
- **Measure how it plays: a failed start cleans up.** If copying the libraries or writing the debug
  emulator failed halfway, the half-made fakelib2 folder could not be removed by Stop; it is marked
  from the start and removed on failure now.
- **Time sync refuses an empty target.** Syncing the clock without NTP and without a time no longer
  sets the console to 1970; it is refused.
- **Profile activate refuses a malformed id.** An account id that cannot be read is an error now,
  instead of being silently replaced by the one derived from the slot.
- **Unreadable files in a selection are skipped, not fatal.** Uploading a selection of files where
  one could not be read used to fail the whole job on that file; it is left out (as the log already
  said) and the rest uploads. A selection with no readable file is refused up front.
- **Web UI: unknown API paths answer 404.** They used to return the app page with status 200.
- **Backport scan and Collection scan end on a crash.** A scan whose worker crashed stayed "running"
  forever (and the backport scan's status call failed every time after); it now ends with an error.
- **IPv6 consoles: the "no loader" message is right.** The port 9021 probe did not work for an
  IPv6 address, so a missing helper was blamed on the loader.
- **Bug reports hide Windows user names (desktop).** With "Remove personal details" on, a path
  like `C:\Users\<name>` inside the report's JSON files (where backslashes are doubled) was left
  as it was. It is now shortened to `~` like every other home folder. The engine log in a report
  is also capped at its last 4 MB, so a report cannot take minutes on a very long session.
- **The app no longer kills an engine you run yourself (desktop).** At start-up, an engine of the
  same version already answering on the app's port (one you started by hand, or in Docker) is used
  as it is; only an engine of a different version is replaced. The engine's log file now also
  rotates during a long session instead of growing without bound.
- **Settings → Engine URL can come back to the built-in engine (desktop).** Switching from a
  remote engine back to the default local address used to be ignored until the app restarted.
- **Reset all app data removes everything (desktop).** The upload queue, payload playlists, the
  downloaded-payload cache and custom payload repos were left behind, and the engine could write
  its connections back after the wipe. The engine is now stopped for the wipe and started again.
- **Sending a payload to a console by host name.** The name is looked up before the 3-second
  connection timeout starts, so a slow DNS answer no longer makes the send fail.
- **Sending a payload labels the right files.** A cached catalogue payload was reported as a
  ps5upload helper because the app's own data folder has "ps5upload" in its name.
- **Save backups: a failed backup no longer costs an old one.** Older automatic backups are
  removed only after the new one has been written.
- **A failed bug report leaves no half-written zip behind.**
- **USB autoloader gets this version's helper.** Right after an app update, "Prepare USB stick"
  could copy the previous version's helper if the Connection screen had not yet extracted the new
  one.
- **Custom payload repos: a corrected asset name is kept.** Re-adding a repo you already added
  now updates its name and asset hint instead of returning the old entry, and an asset hint that
  looks like a path is no longer used as a file name.
- **Restart engine starts the background activity watch.** When the engine failed at launch and
  was then restarted from Settings, finished jobs were not announced until the app restarted.
- **A busy moment no longer restarts a queued upload.** If the app missed one progress check
  (engine busy, a network blip), the queue re-sent the helper to the PS5, which cut off the upload
  that was still going. It now keeps checking and only steps in after several misses in a row.
- **Queue buttons act on the console you are looking at.** With two PS5s, Clear all, Retry failed,
  Start and Stop on Install Package's queue used to act on every console's queue; they now act on
  that console only. Clear all asks first and says how many items it removes.
- **Install Package uploads leave the rest of the queue alone.** Adding a package there started
  every waiting upload on that console too, including ones you had not pressed Start on.
- **Cancelling an upload waits before the next one starts**, so the next item no longer starts on
  the console while the cancelled one is still stopping.
- **Edit image on this computer is on Windows and in the browser version.** Looking inside an image
  (as 7.1.19 said) now really works there; opening an image as a drive stays macOS and Linux only.
- **Quick bring-up waits for its playlist.** If the bring-up playlist was already running, or you
  stopped it, bring-up sent the helper anyway and said it was done. It now waits for the playlist,
  or reports that it was stopped.
- **The browser version** no longer shows desktop-only actions that could only fail (CRC32, Verify
  in Files; Heal home-screen metadata in Games; Send ShadowMount+, which now points to Payloads),
  loads game icons and Collection covers behind a reverse proxy with a base path, and no longer
  waits 30 seconds on a helper send the engine refused.
- **Smaller fixes.** "Play session recorded" no longer shows when collecting the session failed; a
  failed clean-up on Volumes says why instead of the row just coming back; screenshot thumbnails
  no longer turn into broken images after switching consoles; a console's shares no longer show up
  under another console's card; adding a game to the home screen while ShadowMount+ runs no longer
  registers it a second time when handing it to ShadowMount+ fails; the command palette's Games
  heading is translated.
- **Docker `:latest` means a tested release.** The engine images on GHCR are tagged `:latest` and
  `:<major.minor>` only when a release is promoted from pre-release to release on GitHub; a new
  tag publishes `:<version>` alone. `docker pull ...:latest` no longer gets a build nobody has run
  on a console (the same rule as the app's stable update channel).
- **Docker instructions you can paste.** The website's `docker run` line and `make docker-engine-run`
  now set `PS5_ADDR` and `PS5UPLOAD_ALLOW_IP`; without them every request from another machine
  was refused with "403 loopback only".
- **Convert no longer loses files from some .7z archives.** A 7z whose solid block has folders or
  empty files between its files (upload already refuses these) was unpacked short and reported as
  done; Convert now refuses it the same way, and any unpack that ends short of the archive's
  listing is an error, not a success.
- **Zip entry names are checked the same way before and during an upload.** An archive made by
  Windows PowerShell's Compress-Archive (backslash paths) previewed as 0 files and then uploaded
  flat files with backslashes in their names; the preview now says which entry is the problem and
  the upload refuses it. Names like `./x` or `a//b` that previewed fine no longer fail the upload.
  Names in old code-page zips show correctly in the preview.
- **Long transfers survive repeated "console busy" answers.** A multi-hour upload, download or
  console-to-console copy that reconnected several times could fail with "the console stayed
  busy" even though every reconnect had been working; that budget now resets after each attempt
  that made progress.
- **Stop on a console job that has not started yet is honoured,** instead of the job running
  anyway (or being started again after the console forgot it).
- **Console-to-console sends no longer fall back to the relay while the receiver settles** many
  small files after the last byte arrived.
- **Extract all from a .ffpkg works for files over 4 GiB** and no longer holds each file in memory;
  a .ffpkg with a sparse region reads back at its full length.
- **Game images from a folder:** a dangling link or a file name with a backslash (or not valid
  UTF-8) is reported by name before the build starts; reads from network or FUSE mounts no longer
  fail with a spurious "ended at N of M bytes"; two paths that differ only by letter case are
  refused together up front. In .exfat images a full-to-the-byte root folder no longer reads into
  its neighbour, and a file's unwritten tail reads as zeros at its full length.
- **Health check remedies** no longer contain runs of spaces mid-sentence.
- **Restart on a queue row keeps the queue going.** After restarting the item that was uploading,
  the console's other waiting items stayed waiting with nothing running; they now follow as they
  would have.
- **An upload rides out an engine that stops answering for a while.** A few seconds of failed
  progress reads used to count the transfer as lost and re-send the helper, which ended the
  transfer that was still running. The queue now keeps asking for two minutes, and then re-sends
  the helper only if it no longer answers.
- **Files uploads never run the same file twice.** When progress reads failed, the retry started a
  second upload of the same file beside the first; it now waits for the first one instead.
- **The web UI recovers an upload that found no helper listening** by having the engine send the
  helper, as the desktop app does, instead of failing the row.
- **Reset all data always brings the engine back,** even when removing a file fails, and no longer
  logs the planned restart as the engine having crashed.
- **A re-downloaded payload replaces the old copy** instead of sitting beside it, where the old one
  could be the one sent.

Update the helper for everything below.

- **Built on PS5 Payload SDK v0.45.** The SDK now knows firmware 14.00 and 14.10, so the helper can
  start there too. Not tested on 14.x yet; tested on 5.10, 9.60 and 13.60.
- **Disc downloads really work now (#497).** 7.1.19 let the file browser open files on a data disc
  in the drive, but a download of the same file was still refused with "not allowed". Downloads
  (and checksums) now follow the same rule as the browser.
- **Closing an opened save can't damage it any more.** If writing your edits back failed part-way,
  the real save could be left cut short while the app reported success. The edits are now written
  to a temporary file first and swapped in only once complete; if that fails the original save is
  untouched, the app says so, and the edited copy is kept so closing again retries.
- **"Delete user" with "wipe saves" now removes that user's saves**, and only after the account
  was actually deleted (before, it looked in the wrong folder and removed nothing).
- **Backups only take folders the app may manage.** A snapshot of a system path or of the app's
  own pairing and network-share secrets is refused.
- **Network shares (console page):**
  - A share saved without a start folder now scans its whole share for games instead of finding
    nothing; a share that drops or times out during a scan keeps the previous results instead of
    replacing them with a partial list; a start folder that no longer exists is reported.
  - A failed or cancelled copy now shows why it stopped (for example "not enough space") instead
    of "disconnected" after half a minute.
  - Files and folders whose names contain `: * ? " < > |` (common on Linux and macOS NAS boxes,
    e.g. "God of War: Ragnarok") can be browsed, copied and installed.
  - Replacing a file on a share keeps the old version until the new one is in place, so a failed
    rename no longer leaves neither.
  - Removing a share also removes its cached game list and covers.
  - A key-file read error no longer silently resets the key that protects saved share passwords,
    and those secrets can no longer be read through the file browser or downloads.
  - A folder with more than 65,536 entries lists up to 100,000 and says the list is cut short.
  - Library: pressing Install, Copy or Scan twice quickly no longer starts the same job twice, and a
    scan whose share connection was lost says so instead of quietly keeping the old list.
- **Cheats:** a cheat in an XML (SHN) file without a description no longer shows the next
  cheat's description, and one without a name no longer takes the next cheat's name.
- **Clean up (console page):** leaving the section no longer leaves its scan running in the helper,
  and coming back while a removal (or the PC app's clean-up) is still running waits for it instead
  of showing an empty "busy" list. Stop right after a new scan started stops that scan, not the one
  before it.
- **Library (console page):** a scan, copy or install goes on when you leave the section and is
  shown again, with its outcome, when you come back; Stop works while a package from a share is
  being copied for an install and disappears once the console's installer has it; a share's last
  scan that cannot be read is said so instead of "Nothing scanned yet".
- **Console page:** "Show on TV" from the PC opens the folder again even when Files was last opened
  at that same folder and you browsed elsewhere since.
- **Console page:** "Find shares" while editing a saved share uses the saved password when the box
  is left empty.
- **Console page:** the share dialog's buttons, "continue on your phone" and the upload picker are
  spaced on the console's older browser engines too; the Home tasks and drives stop polling while
  the page is in the background.

## 7.1.19

Update the helper for everything below.

- **Files on a disc download now (#497).** Downloading a file from a data DVD or Blu-ray in the drive
  (/mnt/disc) failed with "not allowed". It works now; the disc stays read-only.
- **Bring up automatically (#479, desktop).** A new switch on Connection's Quick bring-up (and in
  Settings → Console) lets the app connect a saved PS5 by itself: when the console's loader
  (elfldr) is up and the helper isn't running, it runs your bring-up playlist, sends the helper
  and runs your auto-loader, with no clicks. Once each time the console starts, about 90 seconds
  after the loader appears so the console's own autoloader finishes first; after rest mode only
  the helper is sent again. Off by default.
- **Stream several packages at once everywhere (#479).** Picking a game, its update and DLC
  together now also works from a saved server, on Android and from "From this device" in the
  browser, and they are queued base game first, then the update, then DLC.
- **Queue icons show right away (#479).** An install that starts as soon as you add it now shows
  the game's icon and name while it runs, not only after it finishes.
- **Look inside any game image on your computer (#479).** Edit image on this computer now opens
  every kind ps5upload reads (.exfat, .ffpkg, .ffpfs, .ffpfsc and debug .pkg) without mounting it,
  on Windows too and in the browser version. Browse folders with their sizes and save any file or
  folder to the computer (checked against the image). For images (not packages) you can also add,
  replace or delete files and write an edited copy next to the original; the copy is read back
  and checked, and the image you opened is never changed.
- **Game Library on the PS5 (#498).** PS5Upload Minion has a new Library section: press Scan and it
  looks through your network shares (NAS or PC) and this PS5's drives for games — .pkg files,
  game folders and disk images — and shows them as a cover grid with title, version, type and the
  system software they need. From the TV, install a package (from a share it is copied to the PS5
  first and the copy removed after), or copy a game folder or image to a drive's homebrew folder and
  add the folder to the home screen. Results are kept on the PS5 so the grid opens at once; scans
  stop at a size limit so a huge share cannot hang them. On the PC, the Servers screen has a new
  "Shares on the PS5" card to add, edit and remove the shares Minion uses, or copy a server you
  already saved.
- **Sort screenshots and clips (#499).** Both tabs in Screenshots & clips can be sorted by date
  (newest or oldest first) or size. Thanks @tanner02.
- **Dependencies updated**, including the zip library (8 → 9); zip entries whose names can't be
  decoded are now read with a best-effort name instead of stopping the archive.

## 7.1.18

Update the helper for everything below.

- **Clean up: get space back on the PS5.** A new Clean up screen (desktop, browser and PS5Upload
  Minion) finds what takes space for no reason: updates of games that are gone, leftover .pkg files
  on any drive (your package library is skipped), PS5Upload's own temp files, download files of
  removed games and leftovers of removed games. Updates of games you still have are listed too,
  unticked, with a warning that the game goes back to its base version. You see sizes and a total
  first, nothing is removed without a confirm, and saves are never touched.
- **Fan control is safer and holds better.** The helper now changes only the target temperature in
  the fan settings (it used to overwrite the rest with zeros), checks it took, and puts your target
  back within about 2 seconds when the system resets it (it was up to 15). Targets go from 45 to
  85 °C and never above the console's own. The fan speed shown was about 4× too high; it's right now.
- **Minion: new Games page.** Start, close, hide or uninstall your games from the TV, with each
  game's version, size and where it's stored.
- **Minion: new Fan page.** Temperatures, fan speed, and the fan target as big buttons (Console
  default, 85, 80, 75, 70, 65 °C) or one degree at a time.
- **Minion: new Processes page.** See what's running and stop a game or payload. System processes
  can't be stopped from here.
- **Minion: install a .pkg from Files.** Pick a package on internal storage or USB to see its icon,
  title, version and type, then install it. USB packages are copied to internal storage first and
  the copy is removed afterwards.
- **Minion: load a payload from Files.** Send an .elf or .bin on the console to the payload loader,
  after a confirm.
- **Extract archives on the PS5.** .zip, .7z, .rar (including multi-part) and .tar archives on the
  console can be extracted into a folder there, from Minion Files and from File system on the
  desktop. Password-protected .zip and .7z work; password-protected .rar can't be extracted on the
  console.
- **Minion: network shares.** Add an SMB share in Minion Files, browse it like a drive, and copy
  files and folders between it and the PS5, without the desktop app.
- **Load payload from File system.** The desktop's File system can send an .elf or .bin on the
  console to the payload loader too.
- **The PS5Upload tile no longer turns into a grey ghost (#480).** ShadowMount+ took the tile over
  and unmounted it a few seconds after it was added; the helper now keeps it. Removing the tile
  checks for longer, a grey tile left behind by an older helper is cleaned up when the helper
  starts, and the result says whether the tile was removed or could only be hidden.
- **Turn PS5Upload Minion off completely.** Settings → PS5Upload Minion has an On/Off switch, and
  Minion's own Settings has "Turn off PS5Upload Minion". Off removes the home-screen tile (no grey
  icon left behind) and stops the page on the console, and it stays off after restarts. The PC app
  keeps working, and you can turn Minion back on from it any time.
- **Minion: Circle on Home.** When the PS5 browser won't let the page close itself, a note says to
  press the PS button to go back to the home screen.
- **HyperHEN's built-in ShadowMount+ counts everywhere.** 7.1.10 taught Installed games about it;
  the setup wizard no longer sends a second ShadowMount+ on top of it, a refused launch no longer
  says ShadowMount+ is missing, and the Payloads "On your PS5" card shows it running.
- **"elfldr is stuck" now names the other cause.** A jailbreak's own payload listener on port 9021
  looks the same from the app: the message now says to send elfldr-ps5.elf through it first
  (Payloads → elfldr), then the helper.

---

## 7.1.17

- **Disk usage counts everything inside a folder (#495).** A folder's size now includes all its
  subfolders, so /data and the folders in it show what they really take up. Disk usage counts
  folders as it goes, with a Stop button, and opening a subfolder afterwards is instant. Links,
  the system's own folders and other drives mounted inside are left out so nothing is counted
  twice.
- **Eject USB drives from File system (#496).** USB drives in File system's drive bar now have
  an Eject button, like the PS5's own Files page. It works like Eject on Volumes: if the PS5 is
  still holding the drive, it asks before ejecting anyway. Ejecting the drive you're browsing
  takes you back to /data.

---

## 7.1.16

- **Pin the screens you use most.** Hover a screen in the sidebar and press the pin, or use the
  pin on its row in More, or "Pin …" in the command palette (Cmd/Ctrl+K). Pinned screens appear
  in a Pinned group near the top, in the order you pinned them; drag them in the sidebar, or use
  Edit in More, to reorder. Up to 12. Nothing changes until you pin something.
- **The install queue shows each game's icon and whether it fits.** Queued packages,
  game folders and images now show the game's own icon before they install. The queue header
  shows how much is waiting to install and how much space is free on the PS5 drive it installs
  to, and warns "May not fit" when it clearly won't. It's an estimate only; each install still
  checks the PS5's space itself.
- **.ffpfsc images build faster and come out smaller (#479).** Convert's compressed .ffpfsc now
  has three levels: Fast, Balanced (the default) and Smallest. On an 18 GB test game, Balanced
  took about a third less time than before and came out 2–3% smaller; how much smaller depends on
  how much the game's files can compress. Smallest takes several times as long for a little more.
  A Smallest image was built, launched and played on a PS5 (FW 13.60, ShadowMount+).

---

## 7.1.15

- **Launching with nobody signed in no longer restarts the PS5's home screen.** Pressing Play
  while no user was signed in (for example right after a reboot) could crash and restart the
  PS5's home screen. The helper now waits a moment for a user, and if there still isn't one it
  says "Sign in on the PS5 first, then press Play again" instead. Update the helper for this fix.
- **LZ4 images compress what each game engine can read that way.** Unity games compress only
  their streamed assets and resource files and keep their startup files as normal files; games
  from engines PS5Upload doesn't recognise compress only their large files (16 MB and up).
  Unreal games keep 7.1.14's rule, and a measured or custom profile still decides everything.
  A Unity game built this way launched and played on a PS5 (FW 13.60).

---

## 7.1.14

- **Convert reads more Kraken-compressed PS5 packages (#493).** Some packages stopped Convert
  with "kraken: chunk too short": Sony stores long runs of zeros as a tiny chunk of a kind the
  converter didn't read. Those chunks decode now. If a package still fails, the error names the
  block's sizes so we can tell what it is.
- **LZ4 images of Unreal Engine games launch.** Converting an Unreal Engine game to an LZ4 image
  packed its project file, which the game can't read from there, so it quit at start. Unreal
  games now compress only their big data files and keep everything else as normal files.
- **Game images from archives.** "Make compressed image" was always greyed out for a .rar, .7z
  or .zip source, and the queue only said "Skipped: 1". Convert now unpacks the archive first
  and names the image after it; anything skipped says why.
- **Removing the PS5Upload Minion tile leaves no grey icon (#480).** Removal now checks the
  console's home screen data and only deletes the tile's files once its icon is really gone,
  retrying and, as a last resort, hiding the icon. A tile you delete on the PS5 itself no longer
  comes back when the helper restarts. Update the helper for this fix.
- **○ on the first screen leaves PS5Upload Minion.** Pressing ○ on Home right after opening the
  page now returns to the PS5 home screen.
- **Builds use patched Node.** The app is built with Node releases that include the October 2026
  security fixes. No released app or image contains Node.

---

## 7.1.13

- **SMB collection moves.** Close metadata readers before moving inspected game folders, and
  wait for pending closes before renames and directory removal. Denied SMB operations no longer
  appear as failed sign-ins. CI checks intact folder moves and Undo on an authenticated Samba
  share with Apple metadata streams.
- **Adjustable avatar crop (#491).** Position a crop horizontally or vertically and center it
  again. Preview and Apply use the same framing in both browser and desktop clients.
- **Files and payloads from a browser (#489).** Choose or drop files from your device, upload
  them to the engine, and review them before sending to the PS5. Send a selected ELF payload
  through the engine to a running loader after an explicit Send action. Archive intake remains
  available in the native app.
- **Reverse proxy hosting (#490).** Docker healthchecks, package uploads, and remote downloads
  respect the configured URL path prefix; console package downloads remain at the root.
  New setup instructions cover dedicated hostnames, subpaths, proxy limits, allowlists, and the
  direct connection the PS5 needs for package downloads.
- **Queue sizes.** Show known sizes on individual pending rows and label unknown sizes clearly.
  These are estimates, not a promise that the destination has enough free space.

Version 7.1.12 was stopped during release validation; these changes ship in 7.1.13.

## 7.1.11

- **Browser avatar upload (#486).** Choose an image from the browser device, preview crop or
  fit, and confirm applying it to the selected console user. Works with Docker engines too.
- **Remote conversion inspection (#485).** Allow slow console image reads to complete beyond
  the ordinary one-minute request deadline, including build preflight and size estimates.

- **Organize the whole collection.** Include supported images and extracted game folders as
  well as packages. File them under each configured collection root, preserve image formats
  and intact game folders, and report skipped items without claiming they are already organized.

## 7.1.10

- **Compressed images in Game files.** `.ffpfsc` files now appear, including images beyond the
  first directory page. Open their folder in Files to decompress before editing; compressed
  images use ShadowMount+ for playback.
- **Truthful tile removal (#480).** Removing PS5Upload's own tile now waits for the removal
  result and reports save/uninstall failures. Update the helper for this fix.
- **Bulk conversion and copying (#479, #481).** Convert recognizes packages inside game
  subfolders, names generic `game.pkg` image outputs after the game folder, and accepts supported
  image/package sources for image conversion. Files can queue further picks during a copy;
  desktop Stream can select multiple packages and queues bases before updates and DLC.
- **Payload setup.** Repair the LZ4 Compression catalogue source, add the upstream elfldr
  download, recognize HyperHEN's specific mount process, and make Quick bring-up easier to find.
- **Back navigation.** Duplicate Back requests now share one pending history navigation.
  Firmware-specific controller mapping still needs the reporter's input log.
- **Conversion diagnostics.** Record stage timings and compression settings for performance
  reports. No compression or small-file speed improvement is claimed.

- **Keep Rename first in the Files menu.** Properties and permissions remain available just
  below it, with Delete last. The phone menu now preserves its familiar action order.
- **Reliable coverage checks.** Transfer speed thresholds run on normal builds; instrumented
  coverage builds continue to check the transfers without comparing their speed.

---

## 7.1.9

- **File properties and custom permissions (#478).** In Files, open Properties to see a file or
  folder's size, modification time and permissions, and set the permissions you need. Applying
  to a whole folder is optional; drives that cannot keep Unix permissions are called out.
- **Restore a hidden Minion tile (#478).** Settings can show, restore or hide PS5Upload Minion
  on the PS5 home screen through your paired connection, even when Minion's LAN access is off.
  Update the helper to use this control.
- **Import a local JSON cheat.** Cheats can now import a trainer from your device or engine
  computer. Imports are checked, never replace existing files and leave toggles off. Use the
  exact title ID and game version; renaming a trainer does not make its patches compatible.
- **Clearer save backup guidance.** Android shows where backups are saved. Save guidance now
  explains account and title restrictions, and no longer presents restarting as a verified fix
  for PS4 restore errors.

---

## 7.1.8

- **Convert reads more Kraken-compressed PS5 packages (#477).** Some packages compressed at the
  highest Kraken level stopped Convert with "kraken: chunk too short" although they were fine:
  a small piece at the start of a block was refused. They convert now.

---

## 7.1.7

- **Organize packages works on your servers too.** Folders on a saved SMB, FTP, SFTP or WebDAV
  server can now be organized like folders on this computer: the same preview, the same
  Platform › Game ID - Title layout, renames only, nothing overwritten, and every run can be
  undone. A dropped connection stops the run cleanly and it can still be undone once the server is
  back. Undo refuses if the saved connection now points at a different server. On WebDAV, folders
  a run empties are left in place.
- **WebDAV servers that redirect folder addresses work again.** Opening a folder on such a server
  (Apache, for example) failed with a sign-in error.
- **Clearer connection errors.** A very short saved password no longer garbles error messages.

---

## 7.1.6

- **Uploading many files from Files is much faster.** Picking several files now sends them to the
  PS5 together instead of one at a time: 240 small files went from over 2 minutes to about 5
  seconds, and 5,000 small files from 44 minutes to under 30 seconds. A pick shows as one task
  with one Cancel, and a stopped upload resumes where it left off.
- **Choose what happens when a name is taken.** Instead of one all-or-nothing Overwrite question,
  each clash offers Skip, Keep both or Replace (Merge for a folder onto a folder), with "do the
  same for the rest". Keep both is the default, so Enter never overwrites, and names that differ
  only in upper and lower case count as the same name.
- **Uninstall tells you whether the game is really gone (#476).** Uninstall used to say
  "Unregistered" whatever the console answered, and then quietly showed the game again if the
  console had kept it. The helper now checks that the game has actually left the console. If the
  PS5 refused, you see an error with its code, and a game that is still installed stays in the
  list with a note instead of disappearing and coming back.
- **Organize packages finds packages that sit loose in a collection folder.** A .pkg placed
  directly in a collection folder (not in a subfolder) was skipped, and with only loose packages
  Organize said no folder held any. They are now organized into the same Platform › Game ID -
  Title layout inside that folder.
- **The server folder browser opens in front.** In Collection → Folders, "Add a folder on …"
  opened its folder browser behind the dialog.

---

## 7.1.5

- **Uploading many small files no longer gets stuck (#475).** Picking hundreds of files in Files
  (for example a Switch firmware folder) stopped after about 30 files with "the console is busy"
  and never recovered. The console now lets go of each finished upload, so every file goes
  through: a 240-file, 347 MB folder uploaded in about 2 minutes 20 seconds in testing.
- **PS5Upload Files is now PS5Upload Minion.** Same page and tile, new name; the tile on the
  home screen picks up the new name the next time the helper starts.
- **Payload catalog fixes.** websrv's newest release showed an error instead of the release,
  because its release notes are empty. A payload whose GitHub page has been taken down (such as
  Ghostpad) now says so plainly and keeps offering the version saved in the app. How long ago a
  release was saved reads like "saved 3 days ago" instead of a count of seconds.

---

## 7.1.4

- **Cheats no longer crash the console.** Switching a cheat on or off could crash the game or the
  whole console on newer firmware (seen with Marvel's Wolverine). Cheats are now written straight
  into the game's memory, the way that works on these firmwares, instead of changing the game's
  memory protection. A cheat now goes on completely or not at all: if any part can't be written,
  the parts already written are put back. Cheats can only change the game itself, never the
  system, and turning one cheat off no longer breaks another that shares code with it. Cheat
  files too large to read are refused instead of being applied in part.
- **Find and download cheats on the console.** In PS5Upload Files, Cheats has **Find cheats**:
  it lists the cheat files for the running game from the same collections the PC app uses,
  marks the one for your game's version, and downloads it straight to the console, where its
  cheats show up at once. If the PS5 can't reach GitHub (for example when DNS blocking is on),
  the page says so.
- **Save backups are named after the game too.** A backup saved on your computer is now named
  like `PPSA01234-Game Name-User.zip`.

---

## 7.1.3

- **Payloads: one place for what's on your PS5.** The Payloads screen now has three tabs:
  Catalog, Send and **On your PS5**. On your PS5 shows a card for each payload that is running
  or installed on the console, with its status, Open (for payloads with a web page), Update when a
  newer release is out, and Stop. **Manage** opens that payload's tools in the card:
  ShadowMount+ mounts, the nanoDNS editor, Payload Manager and HearBridge. Old links to the
  separate tabs still work.
- **HearBridge in the catalog and on your PS5.** HearBridge plays the PS5's audio on ordinary
  Bluetooth headphones or speakers. Its card shows the connected headset, battery, link quality,
  latency, volume and the game's profile; Manage sets volume and mute, reconnects, switches
  between saved headsets, scans for new ones, turns night mode on or off, sets latency, and stops
  it. Pairing, EQ and everything else open in HearBridge's own page.
- **Processes & ports.** The Processes screen now has a Ports tab next to it, showing which ports
  are open on the console and what usually listens there (HearBridge and PS5Upload Files
  included).
- **PS5Upload Files: permissions, new files and text editing.** Info → Permissions sets read,
  write and execute for owner, group and others (or the number, like 755), for a folder's
  contents too; drives that don't keep permissions (exFAT, FAT) say so. Create a new file, and
  edit text files up to 1 MiB with the on-screen keyboard. Saving never leaves a half-written
  file, keeps the file's permissions and line endings, and warns when the file changed since
  you opened it.
- **PS5Upload Files: upload and download from your phone or computer.** When you open the page
  from another device (Settings → Allow other devices), Files has **Upload here** to send files
  and folders to the console and **Download** for a file, or a whole folder as one .tar file.
  The usual Skip / Replace / Keep both choices apply, a cancelled upload leaves nothing behind,
  and a stalled connection is let go so the page stays responsive. On a home network this
  moved about 75 MB/s up and 110 MB/s down.

---

## 7.1.2

- **Save data on a shared PS5 shows whose save is whose.** Each save is labelled with its
  owner's name instead of a number, and the screen starts on the user who is signed in at the
  console; "Whose saves" switches to another user or to everyone. Back up all and Restore all
  act on the saves shown. A backup saved on your computer is named after the game and the user
  (`PPSA01234-Alice.zip`).
- **USB backups are kept per user.** Backups to a USB drive on the console now go into a folder
  per user (`<game>/<name>-<user id>/<date>/`). Before, every user's backups of a game shared one
  folder, so on a shared console "Restore all from USB" could put one user's latest backup into
  another user's save. Backups made before this update are still used when only one user on the
  console has a save of that game.

---

## 7.1.1

- **The app scrolls again on macOS Big Sur.** On Big Sur's older built-in web engine the app
  window lost its fixed height, so no screen could scroll, and the side bar's rows lost their
  left padding. The app's styles now carry the older forms that engine understands.

---

## 7.1.0

- **PS5Upload Files: manage your files from the couch.** A new PS5Upload Files tile on the
  PS5 home screen opens a page in the PS5 browser that fills the TV. It has four sections:
  **Home** (the running game with Close game, the tasks that are running with Cancel, and your
  drives), **Files**, **Cheats** (switch the running game's cheats on and off) and **Settings**.
  The PS5Upload helper must be loaded. If it isn't, the page tries to show a note that says so
  (from a copy the PS5 browser keeps) and opens by itself once the helper answers. After an
  update, a banner offers to reload.
- **Made for the controller.** ✕ selects, ○ steps back, △ opens an item's actions, and the PS5's
  own pointer works too. Every action also has a button on screen. Three short tips show the
  first time, Help lists the buttons that work on the current screen, and Controls shows which
  buttons your PS5 passes on to the page. Dark, Light, OLED and Peach themes, high contrast,
  the language and full screen are in Settings.
- **Browse and organise.** A path bar with Go to path, pinned and recent folders, and your
  drives, with Eject for USB drives and Unmount for game images (refused while a game is
  running). Sort, filter, show hidden files and select all. Copy, cut and paste, with Replace,
  Keep both or Skip when a name is taken (and Apply to all); rename one item or many at once
  with a pattern (a change of letter case alone works too); new folder; delete; Fix permissions.
- **Look inside files.** Info with folder size; Verify (BLAKE3 and CRC32); Decompress a
  `.ffpfsc` back to its image, with progress. The viewer shows text (with find), JSON, a
  summary of a game's `param.json`, hex, and pictures (step through a folder's images); a game
  folder shows its banner. Search finds files by name in this folder or on all drives (the first
  search builds an index), and Disk usage shows what takes the space.
- **Works with the app on your PC.** File System shows the folders pinned on the console
  ("Pinned on console"), and **Show on console** opens a folder on the TV; **Show on PC** on the
  console opens it in the PC app. Files being uploaded from your PC show an Uploading badge.
  These need the 7.1.0 helper; with an older one the app simply doesn't show them.
- **Only the console can open it by default.** Settings → Allow other devices lets a phone or
  computer on your network open the page too. There is no password, so anyone on your network
  can then manage your files; turn it off when you're done. While it's on, text boxes on the
  console show a "Continue on your phone" code to type there instead.
- **The tile is yours to remove.** Settings → Show PS5Upload Files on the home screen removes or
  restores it. The tile is left out of the app's game list (an older engine or Docker image may
  still list PSUP00001).
- **Big app databases no longer hide installed games.** The console's app database was read
  only up to its first 256 entries, and a long list could be cut shorter still, with nothing
  saying so. On a console with many entries, a game installed by a homebrew installer (no
  home-screen metadata folder) that sorted past that point was missing from Games. The app now
  reads the whole database page by page. If the database still can't be read in full, games
  whose folder and registration are on the console are listed anyway, and the app logs a warning
  that the list may be incomplete (#473).

---

## 7.0.34

- **Unity games no longer crash when they run as a folder.** Some game dumps name a file
  `Il2cppUserAssemblies.prx` while the game loads `Il2CppUserAssemblies.prx`. An exFAT image
  ignores the difference, so the game played from its `.exfat`. The console's internal storage
  does not: the same game uploaded as a folder, or converted to one, crashed a second after it
  started. Uploading a game folder, and Convert's game-folder and `.ffpkg` outputs, now give each
  such file the spelling the game loads. Your copy on the computer is left as it is, and
  Convert's checks list what was renamed. Four affected games (PPSA22999, PPSA30883, PPSA31909,
  PPSA33090) launched and stayed running on a PS5 Pro (FW 13.60) once renamed.

## 7.0.33

- **A PS5 update package installs even when its base game isn't there.** The app refused any
  update whose base game wasn't installed ("Install the base game first"), but some PS5 updates
  carry the whole app: a YouTube update package installed fine through the PS5's own debug
  Package Installer while ps5upload refused it. For PS5 packages the app now warns ("the PS5 may
  still accept it") and lets the PS5 decide; if it can't, the PS5's own error still shows. PS4
  updates are still refused, since there Sony accepts the request and installs nothing.
  Stream-installed on both consoles (FW 13.60) with YouTube removed first.
- **An install counts as done when its exact bytes are on the console.** Such a package lands as
  the app, not in the updates folder, so the app looked in the wrong place: it called an
  installed copy "not installed" and could not confirm a finished install.
- **About links to the website.** About now has a Website link to ps5upload.phantomptr.com, and
  the author's name opens phantomptr.com.

## 7.0.32

- **Rest mode is found on a computer with Wi-Fi and a cable at once.** A Mac on both, sending
  through Wi-Fi, got "Host is down" from a sleeping PS5 and showed it as not answering, though
  the same console answered "standby" over the cable. The app now asks every network connection
  on the computer that shares the console's network, and treats "Host is down" as a reason to ask.
  Wake goes out the same way, so it now reaches a sleeping console from such a computer too
  (Mac, Linux and Android; Windows still uses its default connection).
- **Wake is offered whenever the console isn't awake.** The PS5 power card showed Wake only when
  it had confirmed rest mode; it now shows whenever wake is set up and the console isn't known
  to be awake. The card says "In rest mode" or "Not answering", and greys out Rest mode, Reboot
  and Shut down while the console sleeps, since those need the helper.

## 7.0.31

- **Rest mode is shown as rest mode, not as a problem.** A PS5 in rest mode used to look the
  same as one that was off or broken: a red "Not connected", "Helper isn't running" on every
  console screen, and Connection's Check blaming the jailbreak or a VPN. The app now asks the
  console the way Remote Play does (it answers "standby" while it sleeps), and shows a calm,
  blue "In rest mode" in the status bar, the console tabs, Home and the game page. Console screens
  say "Your PS5 is in rest mode" with a Wake button when wake is set up. A console that answers
  nothing at all reads "Not answering", with the setting it needs to stay reachable in rest mode
  (Settings › System › Power Saving › Features Available in Rest Mode).
- **Nothing fights a sleeping console.** The automatic reconnect no longer pokes a console in rest
  mode every 30 seconds all night; it waits, and sends the helper again once the console is
  awake. Uploads that meet rest mode wait ("Waiting for the PS5 to wake") and carry on after the
  wake, without using up their retries; in the browser version they used to fail. Keep-awake skips
  a sleeping console. Measured on both consoles on FW 13.60, including a full rest → wake →
  helper back → rest cycle on the Pro.

## 7.0.30

- **Files fits on a phone (#470).** On a narrow screen every file and folder row carried up to
  nine action buttons, which pushed the name out entirely, even at the smallest text size. Each
  row now shows its name and size with one ⋮ button that opens the same actions as a menu. The
  selection bar stays on one line, with its actions in a strip you can scroll sideways. The
  Recent paths list is solid instead of see-through (on every screen size). The toolbar, drive
  chips and path bar are tighter, so the list starts higher up. The desktop layout is unchanged.
- **Stop helper (#471).** Connection has a "Stop helper" button next to Send helper. It turns
  the helper off on that console and keeps it off: the automatic reconnect leaves the console
  alone until you send the helper again or start something that needs it. The loader stays up,
  so sending payloads still works. It is refused while an upload, download or install is
  running on that console. Measured on a PS5 Pro: the helper exits in under a second.

## 7.0.29

- **Turn a game image or package back into a folder (#469).** Convert → What to make has a third
  choice, "A game folder". It takes any image Convert reads (`.exfat`, `.ffpkg`, `.ffpfs`,
  `.ffpfsc`) or a `.pkg` made with the default debug passcode (Convert's own packages, and fake
  packages from other tools when they used that passcode), wherever it is: this computer, a saved server or the PS5. It writes the game's
  files as a plain folder on this computer, empty folders and the package's icons included,
  checks them against the source, and only then gives the folder its name, so a stopped or failed
  run never leaves a folder that looks finished. A 125 GB exFAT image unpacked in 81 s, and a
  Minecraft package came back file-for-file equal however it was compressed. A retail package, or
  a fake one made with another passcode, can't be opened and is refused with that reason.

## 7.0.28

- **Android: transfers keep going when you leave the app, and you get told when they finish
  (#457).** Android pauses an app soon after it leaves the screen, and the notices that a job
  finished lived in the app's page, which pauses with it. Now, while anything is uploading,
  downloading or installing, ps5upload runs as a foreground service with a progress
  notification ("Uploading … 42% · 1.2 of 2.9 GB · 38 MB/s"), and posts "Upload complete" or
  "Upload failed" when it ends. A queue moves on to the next item in the background too.
  Measured on Android 16: a 1.8 GB upload with the screen off for 12 minutes finished, with one
  "complete" notification. On a computer, a finished job is announced right away while the
  window is minimised or hidden, and the queue no longer waits for the window to come back.
- **Decompress a .ffpfsc on the console (#453).** Files → right-click a `.ffpfsc` →
  "Decompress to .exfat…" writes the game image it holds next to it, on the console, with
  progress and Stop: no download and re-upload through a computer. The console's own kernel
  does the decoding (the way ShadowMount+ reads these files), so nothing extra runs in the
  helper; a first version that decoded in the helper made it crash and was pulled from 7.0.23.
  Measured on both consoles: a 4.5 GB image in 40-65 s, byte-identical to the source. Needs the
  7.0.28 helper.
- **Console to console: pick up a send from another device, and test the connection first
  (#444).** Tasks lists sends between your consoles that another phone or computer started,
  with Watch (follow a direct send), Take over, and Resume here for one that was paused or
  whose device went away. Pausing now stops both consoles' halves, so any device can resume it
  straight away. "Test connection" in Send to another console checks that the sending console
  can reach the other one on the route and address you chose (handy for a ps5-tailscale
  forward), optionally with a small real send. Watching or taking over a send that is still
  running needs the 7.0.28 helper on both consoles.
- **A large .7z upload is no longer called "damaged" when the phone just failed to read it
  (#446).** The 7z decoder turns any failed read of the archive file into "dist overflow", the
  same error a broken archive gives, and since 7.0.22 a broken archive is never retried. So one
  read that failed on a busy phone ended a 70 GB upload as corrupt. A failed read is now reported
  as itself, and the upload retries it. An 84 GiB single-block archive made with 7-Zip's
  defaults decoded cleanly well past 40 GB in testing.
- **"Helper not running" says what to do next everywhere.** Status checks used the old "not
  running or an old version" text; they now say, like a job does, whether the app can send the
  helper (the loader is up) or the jailbreak's loader needs starting first.

## 7.0.27

- **A stream install no longer fails on the PS5 after ps5upload says it's done.** The PS5
  downloads a package in pieces and re-reads some of them; ps5upload added up every byte it
  sent, repeats included, and took that total as "the console has it all". On a small package
  the repeats made up the size of a part never sent, so ps5upload closed the download link
  first: the app's tile appeared and could even open, but the PS5's Downloads showed it failed,
  Retry failed too and Cancel removed it. ps5upload now keeps the link open until every byte has
  been sent at least once. Seen with a 37 MB package on FW 13.60; any size could hit it.
- **"Nothing answered on the ELF loader port :9021" when starting a stream install, then fine
  on a retry, is fixed.** When an install starts, the app also replaces the console's stock
  elfldr with its own fixed build, and the loader port is closed for about a second during that
  swap. An install that started in that second failed. It now waits for the swap to finish, and
  a loader port that is closed for a moment is tried again for a few seconds before the install
  gives up.

## 7.0.26

- **Uploaded game and homebrew folders show up with ShadowMount+ again.** ShadowMount+
  registers a folder as soon as its `sce_sys` has been still for 10 seconds; an upload sends
  those small files first, so it tried while `eboot.bin` was still on its way, failed twice and
  gave up on the title for good (measured on a 13.60 console). A game's `param.json` (and a PS4
  game's `param.sfo`) is now put in place only when everything else has arrived, so the folder
  becomes a game exactly when it is complete. Needs the 7.0.26 helper.
- **A stalled or stopped upload can be continued.** A row that has moved no data for 90 seconds
  says so and offers **Restart transfer**; a row that was stopped, or interrupted by closing the
  app, says so and offers **Resume**. Both pick up from what the PS5 already has. **Retry
  failed uploads** now runs them (it only put them back in the list), and its label no longer
  reads "the retry failed" in most languages.
- **Large solid .rar uploads no longer fail over and over on a retry.** Resuming one reads
  through everything the PS5 already has before sending anything new; the console took that
  silence for a stalled sender and ended the job after 15 minutes, every time. The app now
  tells the console it is still working. Needs the 7.0.26 helper.
- **A .rar's unpacked size is right** when it holds entries of unknown size (RAR5), which made
  the free-space check before an upload add up to nonsense.
- **Payload Manager: update what you stored.** Payloads stored from the Catalog are remembered,
  and the Payload Manager tab offers **Update** when the catalogue has a newer release: it
  stores the new one in its place and keeps its spot in the boot list. Payloads Payload Manager
  installed from its own repository are left to it. (Desktop and Android, where the catalogue
  is.)
- **Files: drag to move.** Drag a folder onto another folder, or onto the path above the list,
  to move it there (across drives it copies, then removes). Files move the same way in the web
  UI and on Android; on the desktop a dragged file still goes out to your computer. Not in the
  Windows app, where the window takes every drag for its own file drop; use Move to… there.
- **A deleted Collection folder no longer breaks the Collection (#461).** Saving the folder
  list checked that every folder still existed, so once one was gone nothing could be saved,
  removing that folder included. Only a folder being added is checked now. A scan skips a
  folder it can't open instead of failing, and Collection names it, marked "Not found" in
  Folders, so you can remove it or plug the drive back in.

## 7.0.25

- **Profile no longer offers "Create User" (#460).** The PS5 has no create-user call a payload
  can use, and the old button only ever tried to rename the console's first user, which fails
  on a jailbroken console with "sceUserServiceGetInitialUser failed". Profile now says to add
  users on the PS5 (Switch User, then Add User). Renaming and deleting users are unchanged.

## 7.0.24

- **Payloads → Ports: see what is listening on the PS5.** Every port in use, TCP and UDP, with
  what usually listens there (elfldr, ftpsrv, Payload Manager, nanodns, the ps5upload helper,
  Remote Play) and whether a PC can reach it or only the console itself. Ports with a web page
  open in your browser from there. The helper finds them by binding each port and letting go
  at once, so no payload ever sees a connection; a full pass takes about a second. Needs the
  7.0.24 helper.
- **Folder games on a USB drive are no longer described as /data/homebrew folders (#452).**

## 7.0.23

- **Payload Manager 0.6 works again (#458).** 0.6 refuses changes without its request marker
  and wants POST for launch and delete, and keeps payloads in slots. The fallback launch,
  storing, deleting and "Load at boot" now work with 0.6.1 as well as 0.5.2.
- **Games is smooth with a big library (#450).** Covers come as small cached thumbnails
  (about 20 KB instead of 300-700 KB), and screenshot thumbnails load two at a time and stop
  when you leave the screen instead of filling every connection to the console.
- **Hidden home-screen icons stay hidden (#450).** The console shows an app's icon again every
  time it starts; the helper now hides it again a couple of seconds later. Icons hidden with
  earlier versions are picked up.
- **The game page shows where the game runs from (#452):** the image on your external drive,
  not a leftover folder in /data/homebrew.
- **Sending the helper no longer hangs for 15 s** when an old copy is stuck and serving nothing.
- **Android save backups are no longer 0 bytes (#451).** They go to Downloads as
  `<title>-<date>.zip`, and the message says where.
- **Tasks shows speed and ETA (#444)** for transfers, like the Files queue.
- **Convert:** "backported" only for real backports (an older SDK than declared is no longer
  called one), the game's ampr_emu 0.3.x version is read (#449), and when LZ4 needs the newer
  runtime it points at the checkbox that adds it.
- **Fast verification by default (#459, thanks quer3q).** Convert checks structure, sizes and
  small files in full and a seeded sample of the rest; "Full verification" re-reads every byte.
- **"Last seen" is translated (#454, thanks EnriqueWood).**
- **Payloads: export and import playlists**, with the auto-loader choice and your custom repos,
  to share a working setup.
- **Linux packages: the update command to copy (#456).** On Bazzite and other rpm-ostree
  systems, Settings → Updates shows `rpm-ostree uninstall ps5-upload --install <rpm>`; dnf and
  apt installs get theirs.
- **Helper crash reports say where.** A fault now logs the address and instruction.

## 7.0.22

- **HDR PNG carries the capture's ICC profile (#448).** 7.0.15 wrote the cICP tag only;
  viewers that go by the ICC profile (and the reporter's) showed the image as SDR. Sony's
  "ScreenCapturePQ" profile is now read out of the .jxr and embedded as iCCP in both HDR
  variants, with cICP beside it in the tagged one.

## 7.0.21

- **Fix: the image format could not be changed.** Picking .exfat or .ffpfs snapped back to
  .ffpkg (7.0.20 wrote the old format back a moment after the new one).
- **An image can become another image.** An .exfat, .ffpkg or .ffpfs on this computer, a
  saved server or the PS5 can be rewritten in another format (an .exfat into a .ffpkg, say);
  the output is named after the source without its old extension, and never overwrites it.

## 7.0.20

- **Convert remembers what it is making.** Leaving the screen during an image build and
  coming back showed "A package" selected and package stage names while the image kept
  building. What to make and the image choice are now remembered, follow the build that is
  running, and an image build's stages read "Plan image", "Write image", "Read the image
  back".
- **Fix: the game page could crash on "Measure how it plays".** When the engine's reply had
  no state (an engine without the route, or a test stand-in), the card threw and the whole
  game page fell back to the error screen. It now treats that as nothing recorded.

## 7.0.18

- **LZ4 packs for games whose ampr_emu is missing or too old.** When the check finds a game
  that reads through AMPR but ships no `fakelib/libSceAmpr.sprx`, or one that predates asset
  packs, the LZ4 option now offers "Put ampr_emu 0.4.2.1 into the image": the engine fetches
  drakmor's release once (checked against a known digest, never bundled) and writes it into
  the image, keeping the game's own copy beside it as `libSceAmpr.sprx.orig`. This is the
  runtime gap behind #449.
- **A game that does not use AMPR is told so.** The LZ4 option explains that nothing in such a
  game could serve asset packs, and points at .ffpfsc, which ShadowMount+ decompresses for any
  game, instead of just refusing.

## 7.0.17

- **Open a save and edit its files.** Save data has an Open save button per save: the helper
  copies the save image under `/data`, unseals its key through the console's own pfsmgr and
  mounts the image decrypted, and Files opens on it. Read, replace or add files; Close &
  write back unmounts it and copies the image back into the real save only if something
  changed, so a look leaves the save untouched. One save open at a time. PS5 saves verified
  on FW 13.60 (an untouched open keeps the image's timestamp); PS4 saves (`sdimg_*` with the
  key in `<name>.bin`) follow the same path but have not been tried. The recipe is
  earthonion's garlic-savemgr, credited in the README. Needs the 7.0.17 helper.

## 7.0.16

- **Measure how a game plays, then pack it that way.** A game's page has a new card for a
  folder game on the connected console: Start measuring puts drakmor's measuring build of
  ampr_emu into the game's `fakelib2` (ShadowMount+ loads it over `fakelib`, nothing the
  game ships is touched), you play, and each session is recorded when the game closes (or
  with Record session). Build profile turns the sessions into a per-game LZ4 profile: block
  size, layout and hot flag per file from how it was actually read, and the decoded cache,
  physical cache and worker counts from an LRU simulation of those reads. Convert's LZ4
  option picks the profile up for that title ("measured from N play sessions"). Stop
  measuring removes the measuring build again. The generator is a port of drakmor's
  `ampr_pack_profile.py` and matches its output byte for byte on a reference trace.

## 7.0.15

- **Game images of a libSceAmpr game get a fresh ampr_emu.index (#449).** A dump's index is
  often stale (files added, trimmed or resized since it was written), and a plain .exfat,
  .ffpkg or .ffpfs image carried it as it was, which crashes the game the moment it touches a
  file the index has wrong. The image now carries one generated from its files, as a package
  and an LZ4 image already did.
- **Connection says which of three things is wrong (#447).** "The helper is not running or is
  an old version" sent people in circles. The app now tells them apart: the helper is down
  but the console's payload loader answers (so Update helper will work); nothing answers at
  all (run your jailbreak's loader first); or an older helper is running (Update helper).
- **HDR screenshots as HDR PNG (#448).** Screenshots has a "Convert as" choice: SDR PNG as
  before (tone-mapped, opens everywhere), HDR PNG (16-bit BT.2020 PQ with a cICP tag, which
  HDR-aware viewers and browsers show as captured) or HDR PNG without the tag, for apps that
  refuse it. Desktop app only, like the converter itself.

## 7.0.14

- **A game on the PS5 or a saved server can become a game image.** Convert refused to write
  an image unless the game folder was on this computer, while a package build happily read a
  `ps5://` or `remote://` folder in place. Images now take the same sources: the game is read
  through the helper (or from the server) as it is written, nothing is copied first.
- **Convert walks you through it.** Four steps that read in order: ① the game, ② what to
  make, ③ its options, ④ build & install. "What to make" explains a package and a game image
  side by side and marks the one that suits the game on your PS5 (a PS5 game on firmware
  above 11.60 installs as a package but will not play, so the image is marked there; a PS4
  game or an older firmware marks the package). Options show only what applies: Kraken
  compression and game language for a package; filesystem, .ffpfsc compression, LZ4 packs
  and the read-back check for an image. Build & install says in one line what it will make,
  of which game, where. The queue has the whole width below.

## 7.0.13

- **Game image builds: the read-back check is no longer the slow part.** After writing an
  .exfat image the engine reads it back and hash-checks every file. The exFAT reader fetched
  one 64 KiB cluster per read and, for a big file, walked its chain from the start on every
  read, so the check crawled on fast drives. It now keeps the FAT in memory, continues where
  the last read stopped and reads whole runs of clusters in one call, and hashing uses every
  core. Measured on a 10 GB image in cache: 169 MiB/s before, 3.7 GiB/s after. Convert has a
  new **read-back check, per read** choice (1 to 32 MiB) for anyone whose disk prefers a
  different size; 8 MiB measured fastest and is the default. The check itself is unchanged.
- **The game page is lighter.** The Overview card that repeated the hero (title id, name,
  size, path) is gone: the path, last played and Screenshots & clips now sit in the hero. Each
  copy on your drives is one compact row: its facts on one line, the path under it, the one
  action most people want (Send to PS5 or Install) as a button and the rest (copy path, copy
  install link, Convert, show in file manager, move to Trash) behind a ⋯ menu.
- **7z uploads: a damaged archive stops instead of retrying (#446).** When the LZMA decoder
  gives up on a cut-short or corrupt stream ("dist overflow"), the job used to fail as if the
  connection had dropped, so the queue retried it again and again, decoding the same bytes to
  the same end. It is now a corrupt-archive failure that names the entry and how far into it
  the decoder got, and asks you to test the archive with 7-Zip before trying again. The
  archive in the report was not available to us; if yours passes 7-Zip's test and still fails,
  say so on the issue.
- **Console to console: choose the route and the address (#444).** Send to another console…
  has a **Change…** link under the route note: **Auto** (as before), **Direct only** (never
  through this device, for a phone on mobile data; if the consoles cannot connect the send
  fails and says why) or **Through this device**. With Auto or Direct only you can also give
  the address the sending console dials to reach the other one, for setups where the address
  this device uses is not the one the consoles use between themselves: with ps5-tailscale, a
  local forward on the sending console (127.0.0.1:19120 → the other console:9120). The choice
  is remembered per pair of consoles. The consoles' keys and the one-time ticket still decide
  who may send, not the address. Taking over a running send from another device, and a
  "test direct connection" button, are not in this release.

## 7.0.12

- **Convert: a "Stored" package option (no compression).** Reports of packages that install but
  will not start on FW 8.60 and 10.40 arrived while compressed packages have only been proven
  to play on FW 5.10. Stored writes the same block layout with every block uncompressed, the
  one form that has played on hardware; the package is the game's size. Pick it under
  Compression if a compressed package installs but will not launch, and please say so on
  GitHub, with your firmware, so the default can be set right.
- **Helper mismatch notice** now says there is nothing to do on the PS5 itself: Reload helper
  sends the matching helper from the app.
- **RAR errors keep the library's reason** after the advice, so a report can be diagnosed.

---

## 7.0.11

- **Game page: Install on a package card.** "On your drives" showed a package with only Copy
  path and Copy install link; packages now have Install, which queues them streamed from the
  drive (or server) they sit on, like the console row's offers.
- **Settings → Accessibility → Reduce transparency (#443).** Turns off the frosted-glass blur
  behind panels, the one thing that keeps the graphics card busy while an upload redraws its
  progress on Windows. It follows the OS "transparency effects" setting until you change it.
  (Motion → Reduced already did this as a side effect and still does.)

---

## 7.0.10

7.0.9 was tagged but never published: its Android build failed on a desktop-only permission
(the file drag-out plugin), caught before the release existed. Everything below ships here.

- **The app no longer sends the helper into a console that is still booting.** With the app
  open while the PS5 started, the automatic helper restore fired the moment the loader port
  answered, which on a cold boot is before kstuff and the rest of the jailbreak chain are
  loaded; an FW 11.40 console crashed three times out of three. The automatic restore now
  waits 90 seconds after the loader first appears. Your own sends from the Connection screen
  are not held.
- **Payloads → Payload Manager.** A new tab for itsPLK's Payload Manager on the console: what
  it stores, Launch and Delete, and its boot list (load at boot, order). On the Catalog tab,
  **Store in Payload Manager** keeps a downloaded payload on the PS5 under its own name; an
  existing folder is confirmed first, because Payload Manager replaces that folder's other
  files. Payload Manager itself and LZ4 Compression (on-console game compression by
  theghostonline) are in the catalogue, and the Connection screen's scene tools open their
  web pages.
- **Files: drag a file out of the window** onto your desktop or file manager (desktop app).
  The first drag fetches the file into a staging folder; keep holding the mouse button, or
  drag it again once it says it is ready. Files over 4 GB keep using right-click → Download.
- **Volumes: Eject a USB drive.** Unmounts `/mnt/usbN` so it can be unplugged safely. The
  PS5's own services usually hold the drive open, so the app offers "Eject anyway", which
  flushes the drive first; just make sure no game or app is reading from it.
- **Stopped uploads resume for 7 days, and Stop says so (#440).** Stop has kept what already
  reached the PS5 and Start continued from there since 6.0; the app forgot a one-shot
  upload's resume id after 24 hours though, while the console keeps the data for 7 days.
  Both now agree on 7 days, and the Stop buttons explain what is kept.
- **Home at a large Text size.** The action tiles squeezed their labels to one letter per line
  ("U p l o a d") once the text was big enough. Home's grids now answer to their own width,
  so they drop to fewer columns, and a tile too narrow for icon and label side by side
  stacks them.
- **"Coffee or tokens"** replaces "Buy me a coffee" on Home, About and the site.
- README and DISCLAIMER say how the project is built (with AI coding tools, directed and
  tested by the maintainer) and what that means for you.

---

## 7.0.8

- **Hide an icon from the PS5 home screen.** For shortcuts and loaders you set up once and never
  open again: Games → ⋯ → **Hide from home screen**. It stays installed and playable, a
  "Hidden" badge marks it, "N hidden from the home screen" at the top finds them, and ⋯ →
  **Show on home screen** brings it back. Only the icon's visibility changes (the same flag the
  PS5 uses for its own hidden apps); system apps can't be hidden, and the console's app list is
  backed up before the first change. The home screen updates the next time you open and close
  any app.
- **Upload: "Limited by" names the right cause.** When the console was idle waiting for data, the
  upload said "console memory"; it now says "network" (for example a PC sharing its connection
  with the PS5 while it is busy converting).

---

## 7.0.6

- **Your PS5 got a new address? The app finds it.** When the router gives the console a new IP,
  the saved address stops answering. While it does, the desktop and Android apps look for the
  same paired console on your network and, once it proves who it is, show "Your PS5 now answers
  at …" with **Switch**. A different PS5 is never offered. (It needs the helper running at the
  new address; after a reboot, use Find PS5s on Connection.)

---

## 7.0.5

- **OLED theme is back, and there's a new Peach theme.** OLED is dark on pure black, so an OLED
  screen's pixels stay off; Peach is a warmer light theme with a cream window and a burnt-peach
  accent. Pick from four in Settings → Appearance. The sun/moon button flips between the light
  and dark you last picked, so OLED goes to Light and back to OLED. If you used OLED before 7.0,
  pick it once more.
- **Remote Play: the pxplay number is right.** It was worked out with the account ID's bytes in
  the wrong order, so pxplay refused it. The account ID field now takes the hex ID (with or
  without 0x), the base64 ID or the pxplay number. The PIN itself was always correct.
- **7z uploads on 32-bit Android:** archives with more than 4 GiB in one block (most game
  backups) failed with "dist overflow", and files over 4 GiB inside an archive were cut short.
  They upload in full now.
- **Upload's buttons say what they do.** The next step is the one blue button: "Start upload"
  in the confirm is blue again, Retry is blue after a failure, and Add to queue is blue while
  the queue runs (Upload waits then). "Cancel" before an upload has started is now "Change
  source", and "Build the image, then upload it" is no longer a second blue button competing
  with Upload.
- Remote Play names the signed-in account by its slot ("Slot 7"), the same as Profile.
- **Upload: the "exfat" destination is a folder, not a conversion.** Its hint is now shown as
  text (phones have no hover) and says so, and sending a game folder there warns that it will
  arrive as a folder and points to "Or send it as one game image", which builds the .exfat.

---

## 7.0.1

- **Collection scans show their progress:** what the scan is doing (finding games, reading
  each item, finding names and covers, saving), how far it is, the item it is reading and how
  long it has taken; afterwards, when the last scan finished and how long it took.
- **One scan at a time, shared:** pressing Scan while one is already running (the automatic
  refresh, or another window) follows that scan instead of saying the collection could not be
  read.
- "Import from PS Game Library" is gone.

---

## 7.0.0

A new look for the whole app, a better Android app, and a long list of fixes.

- **New look, modelled on macOS 27.** Light and dark themes with a calm neutral window, a sidebar
  that runs to the window edge, rounded cards, one blue accent and your system's own typeface.
  Home has simple action tiles and a console panel that stays beside the page; every screen,
  desktop and phone, was brought into the new style. Your old theme choice carries over.
- **Android catches up.** Install or download from a link, install straight from a saved server,
  community cheat search and online covers now work on Android too, and the app icon is the
  PS5Upload logo. Layout fixes for phones throughout.
- **Convert:** AMPR LZ4 asset packs for exFAT game images (for games that use ampr_emu 0.4 or
  newer), one place to choose what to make and what happens after, and a queue that only adds
  real games and takes several game folders at once.
- **Captures:** view the app's own screenshots large, page through and delete them; delete PS5
  screenshots and clips too.
- **Game page:** install updates and DLC right where they are listed.
- **Sturdier:** uploads, installs, builds, link downloads and PS5 to PS5 copies recover from
  missed checks, crashes and interruptions instead of failing or hanging; status checks no
  longer slow transfers down.
- **Easier to use:** keyboard focus stays inside dialogs, right-to-left languages are mirrored,
  narrow windows no longer clip, error cards have Retry, and every string is translated into
  all 21 languages.
- **Under the hood:** the payload is built with PS5 Payload SDK v0.44 (`make update-sdk` moves
  to the latest), and the engine refuses console actions that don't name a console.

---

## 6.8.2

A clean-up release: every screen was gone through for things that no longer make sense, and
the code nothing used was removed.

### Fixed

- **The upload speed limit was up to 8× too high.** It held each of a transfer's connections to
  the limit instead of the whole transfer, so 10 MB/s could run at 80. It now limits the whole
  upload, and also applies to uploads from Files and to single files, which ignored it before.
- **Stop on Upload and on Files downloads now really cancels.** It only stopped watching
  before; the transfer kept running.
- **First-time setup and "Bring up PS5" now pair with a new console** instead of timing out:
  they send the helper the same way the rest of the app does.
- **Home's Servers card** could show twice or vanish once you had activity; it shows once.
- **Kill on Running apps** now uses the same close as Close game, which works on firmware where
  the plain close fails. The game page can close a running game too.
- **Fan presets were labelled backwards** (the quiet one said it was louder). Fixed, and fan
  changes ask first.
- **Profile, Shell and Payloads in the web UI**: Profile's confirms work there, Shell is hidden
  there (it can't run), and Payloads offers the ShadowMount+ and nanoDNS tabs that do work.
- **Send payload** no longer says an unreadable or empty file "looks OK".
- **Cheats**: Refresh only re-reads the list; re-applying to the running game is its own button.
- **Reset all settings & data** now names everything it deletes (pairings, the Collection,
  saved servers and passwords, backport libraries and more).
- Search results open the folder in Files.

### Changed

- **Bug report** sits right under Home in the sidebar and can't be hidden.
- **Removed screens that only repeated others:** Dashboard (Home has it all), Fan Curve (the
  console only takes one target temperature; the Console screen sets it), the speed test
  (Health has it), and the typed "From another PS5" card on Upload (Files → Send to another
  console does it better). Stats is a tab of Tasks.
- **Game page:** fewer tabs (Media, Storage and Play Time repeated the overview); play time
  everywhere comes from the console's helper.
- **Settings:** grouped by what they affect (Console, Installs, Files & saves, Backporting);
  options that did nothing (Color blind palette, Screen reader hints, Density, the PS5 power
  tick) are gone; desktop-only options are hidden in the web UI.
- "Connections" is now **Servers**; "Backup" is **Console snapshots**, and says the snapshots stay
  on the PS5.
- Many texts were corrected to say what the app does today (no FTP, current screen names).
- **Removed dead code** across the app, engine and console helper, including the old FTP server
  and the FTX2 upgrade shims, and 415 unused translations.

---

## 6.8.1

### Fixed

- **Convert's queue always made a package.** Picking a game image (.ffpkg, .exfat or .ffpfs, or
  compressed into a .ffpfsc) and then queueing the game still built a .pkg: the queue only ever
  made packages. The queue now has a **Make** choice, a package or a game image, and choosing
  image options under ③ switches it to the image you picked. Each queued game shows the file it
  becomes (.pkg, .ffpfsc, ...) and is built as exactly that. A queued image can be kept or sent
  to the PS5 through the Upload queue. Only game folders on this computer can become images;
  others are skipped with a note.

---

## 6.8.0

### New

- **Send files from one console to another (#433).** In Files, select files or folders and choose
  **Send to another console…** (in the toolbar or a row's menu). Pick the console and the folder
  on it; before anything runs you see whether it fits and which names already there get replaced.
  Each item is queued on that console as a copy, and the originals stay where they are. The queue
  row says where it came from.
- **Straight between the consoles (Beta).** When the two consoles can reach each other, the copy
  now goes directly from one to the other instead of through this computer, so the computer's
  network and disk no longer slow it down. When they can't (different networks, an older helper,
  a firewall), it goes through this computer as before, and the queue row says which way it went
  and why. Both routes pick up where the other left off. Both consoles need the 6.8.0 helper for
  the direct route.

---

## 6.7.4

### Fixed

- **Send helper took 20 to 40 seconds.** The console showed the helper arriving at once, but the
  app kept waiting. When you pressed Send helper while the app was also re-sending the helper on
  its own (after a reconnect, or to update it), two helpers started together and spent that time
  fighting over which one stays. The app now sends one helper per console at a time: a press
  during an automatic send waits for that helper instead of starting a second.

---

## 6.7.3

### Fixed

- **A failed or interrupted conversion no longer leaves files behind (#432).** Making a game image
  wrote a temporary `.partial` file the size of the image into the output folder. If the build
  failed (on Windows the cleanup often lost to an antivirus still reading the file) or was cut
  short, it stayed there, taking up the drive with nothing showing where. Each conversion now
  clears those leftovers and unpacked archives that no running job is using, before it starts and
  after it fails. Only the app's own temporary files are touched.

---

## 6.7.2

### Fixed

- **Collection covers, for real this time.** 6.7.1 let the covers through the engine's guard only
  in a form the desktop app's window never uses, so they stayed blank there. The app now fetches
  them the same way it already fetches console icons when the window can't load them directly,
  so every game read from your drives shows its cover in the Collection and on its page.

---

## 6.7.1

**Fixes: Collection covers, multi-part RAR uploads, and a full drive's leftover file.**

### Fixed

- **Collection covers.** The engine refused the app's requests for the covers it had read out of
  your games, so a game with no online cover showed its initials and the game's page showed a
  broken image. They show now.
- **Cheats on a game's page** no longer shows "no cheat files found" as an error when a game simply
  has none.
- **Multi-part RAR uploads (#429).** Resuming an upload from a `.part1.rar`/`.r00` set failed with
  "the archive lists its entries in a different order than it extracts them" whenever a file
  already sent was split across two parts. Resuming works now.
- **When the PS5's drive fills up during an upload,** what was sent is kept so Retry continues it,
  but nothing said so and it holds its whole size. The failed upload now names that partial file
  and offers to delete it.
- **Stopping a stream install right after it started** removed it from the list but left it
  running; it is stopped now.
- **0x80B21104** explains that this console will not take this package, and links to the FAQ.
- **Can't reach the PS5?** The Connection screen now suggests turning a VPN off.
- **Sending a new helper** now also ends any stray copy of the old one still running on the PS5,
  once the old one has had time to finish exiting.

---

## 6.7.0

**One page per game: every console and every copy, wherever you open it from.**

### New

- **A page for every game.** Open a game from Ready to play, Game files, the Collection,
  Upload, Install Package's package menu, or the command palette, and you get one page that shows:
  - **Each of your consoles:** installed or not, which version, and how old that is ("now" for
    the one you're connected to, "as of 2 h ago" for the others). A refresh button checks a
    console again.
  - **Every copy on your drives,** with Send, Convert, Copy install link and Move to Trash.
  - **What each console could take from your drives:** the game with its update and DLC, a
    newer update, or missing DLC. Install it on any console, not only the connected one. The
    console's row shows how it's going, and Open goes to that console's activity.
- **The app remembers what each console has,** so the page works while a console is asleep. It
  forgets a console you remove or move to a new address.
- **Updates and Add-ons** on a game's page now also list newer packages from your drives.
- **The command palette** finds games in your Collection by name or title ID.

### Changed

- Clicking a game in the Collection opens its page instead of a pop-up.
- "Open library" now says "Open Games". Install Package says "screen" (not "tab") for the
  Connection and File System screens.
- On a phone, the Games tab stays highlighted while you're in the Collection, and screen readers
  are told which section is open.

### Fixed

- The Collection's "Progress shows in Install Package" link went to Home.

---

## 6.6.3

**Housekeeping.** No changes to the app. The engine's own tests now clean up their temporary
files when they finish.

---

## 6.6.2

**Fixes: the Windows app connects again, one game goes to two consoles, and bug reports work on
desktop.**

### Fixed

- **Windows: "engine failed to start" and no connection (#427).** An older engine still running
  in the background, or an antivirus scan, kept the app from writing its new engine, so it never
  connected. The app now starts its engine anyway, and the error says why if it still fails. An
  engine that crashes while starting is reported straight away instead of after 30 seconds, and
  a leftover engine from an older version is shut down more reliably.
- **The same game to two consoles.** A game being sent or installed on one PS5 showed as busy on
  every PS5, so it could not go to a second one; the engine also refused to stream a package that
  another console was still installing, and Convert refused the same game for a second console.
  Each console is now separate.
- **Bug reports on desktop.** Creating a report failed every time with "Duplicate filename:
  README.txt". Two screenshots with the same name no longer fail it either. Switching consoles
  keeps each console's draft, and a failed Download zip now says so.
- **Leftover files.** A browser upload that stops halfway no longer leaves the partial package on
  this computer for a week, and a link download that fails can be retried.

---

## 6.6.1

**A new Bug report page that gathers everything we need, and two or more consoles no longer
step on each other.**

### New

- **Bug report.** Open it from the command palette, or from the link on any error. One page:
  say what went wrong, add screenshots, check your setup (filled in for you), and pick how far
  back the logs go (the last 15 minutes up to the last 7 days, or a time you choose). Everything
  the app, the engine and the PS5 recorded in that time goes in. Then post it as a GitHub issue,
  copy it for the Discord #bugs-report channel, or download the zip. IP addresses, serials, MAC
  addresses, home folders and keys are removed before anything leaves your computer.
- **Screenshots for reports.** The Capture button at the bottom right of the desktop app takes a
  picture of any screen. The Bug report lists your captures to pick from and adds one you take
  while writing it. You can also add, drop or paste any image.
- **The app now keeps a timeline.** Connection drops, reconnects, helper crashes, failed installs
  and engine restarts are noted as they happen, along with the helper's own log from each PS5,
  so a report shows what happened even when the console has since restarted. It also notes when
  the web UI reloads itself and why (#418).
- **Buy me a coffee** is now on Home too, under the connection badge.

### Fixed

- **Switching consoles mid-task.** A check, a payload send, a bring-up or a folder pick that
  finishes after you switched to another PS5 now lands on the console it started on, not the
  one on screen.

## 6.5.2

**The helper no longer crashes on the Hardware screen, and a crash no longer locks it out until
you restart the PS5.**

### Fixed

- **Helper crash on FW 13.60 (#417).** Opening Hardware could crash the helper ("signal 11 while
  serving frame 88"). The console health readout now reads its values safely, and a reading the
  firmware doesn't support shows as unavailable instead of taking the helper down.
- **After a crash the helper can be sent again right away.** A crashed helper used to keep its
  port, so the next one failed with "ports still held" until the PS5 was restarted. It now exits
  cleanly and frees the port.

### New

- **Files: New folder in the right-click menu.** Right-click a file or folder, or the empty space
  in the list, to create a folder there. The empty-space menu also has Paste here and Refresh.
- **Payloads: "Send file" is now "Send payload".**

## 6.5.1

**Send games from the Collection in one click, and stop an install you no longer want.**

### New

- **Collection: Send to PS5.** A game kept as a folder, image or archive goes to the PS5 from its
  details: pick the copy, send a game folder as it is or as one compressed image, choose the
  drive and folder (it tells you if it won't fit), and it starts right away. The details and the
  game's card show how it is going.
- **Bring this PS5 up to date** is now a bar on the Collection whenever updates or DLC are
  waiting, not hidden in a menu.

### Fixed

- **Stop an install that is running.** A running install now has Stop, and the queue lets it go
  within seconds. Use it after cancelling the download on the PS5, which the app can't see: it
  no longer stays stuck until you restart the app. After a minute with no data asked for, the
  install says so and points to Stop.
- **Starting one thing doesn't start everything.** Installing, sending from the Collection,
  Upload's "add and start", retrying a task and uploading a built image start only what you
  just added; other uploads waiting for Start keep waiting.
- **Covers** show after a scan even when the first try came too early.
- **Screens no longer freeze (can't scroll)** after a dialog closes on one console while you look
  at another, for example with an upload running on one PS5 and the other PS5's Upload open.
- **Pair another device from a paired one:** **Connection → Let another device pair** opens the
  PS5 to a new device for five minutes, the way out when a web UI (or a new phone) is refused
  with "not accepting new pairings". When the PS5's loader isn't running, Send helper now says
  so instead of "Connection refused". For Docker: map `/data` to a host folder so the pairing
  key survives a container update (FAQ).

## 6.5.0

**The Collection, Move to…, and a big round of fixes: Android connects again, the helper starts
on FW 5.50, and the web UI can pair.** Update the app; it updates the helper by itself.

### New

- **Collection:** every game in the folders you add (packages, game folders, game images,
  archives, PS3 packages), grouped by game with its updates and DLC, duplicates and their size.
  Search, filters, grid or table, covers, exports, automatic rescan. Folders on a NAS (SMB, FTP,
  FTPS, SFTP) are scanned in place without mounting. **Import from PS Game Library** brings its
  index over; PS Game Library is now part of ps5upload.
- **What this PS5 has:** each game shows whether the selected console has it and at which
  version. Install a game with its update and DLC, just the update or the missing DLC, or
  **Bring this PS5 up to date** in one go.
- **Copy install link:** host a package for a console (or any device you allow) to fetch itself;
  **Serving** lists the links and stops them.
- **Organize packages** renames and files packages the way PS Game Library does, with a preview
  and undo. **Move to Trash**, **Keep the largest copy** and **Clean up junk files** (`._`,
  `.DS_Store` and friends) tidy the drives.
- **Send a game folder as one image:** Upload builds a compressed `.ffpfsc` (or `.ffpkg` /
  `.exfat`) and uploads it by itself. Convert writes `.ffpkg`, `.ffpfs` and `.exfat`, compresses
  while writing and checks every image afterwards (writers from PS5 Dump Forge, thanks quer3q).
- **Files: Move to…** picks a drive's homebrew folder, a recent folder or any folder and tells
  you first whether it moves instantly or copies to another drive, and whether it fits.
- **Files: Set permissions (777)** for any file or folder.
- **Sign in to PlayStation Network (offline)** in Profile, for Remote Play.

### Fixed

- **Android:** 6.x could not connect on Android 17 ("Port 9021 is not open"). The app now asks
  for local network access and shows a red bar until you allow it.
- **Helper on FW 5.50:** every 6.x helper stopped before it started on some firmware (5.36
  worked). Fixed for the helper, the installer and the patched elfldr.
- **Web UI pairing:** the self-hosted web UI can now send the helper (which pairs it), and no
  longer says "ready" while it isn't paired.
- **Screenshots crash loop on Linux:** a damaged capture can no longer close the app; each one
  is decoded on its own.
- **Installs started your queued uploads:** an install now runs by itself; uploads you queued
  wait for **Start**.
- **Moves to another drive** check each copied file before removing the original (Cut and
  Paste too), so a short copy never costs the original.
- **An install that finished while the app was closed** shows as done instead of "interrupted".
- **The app can't reach its engine:** every screen now says why and offers **Restart engine**.
- **Health check** starts the package installer if it isn't running yet.

### Better

- **"The PS5 declined the install"** now shows Sony's error code with what it means, and how far
  the console got (refused at once, part-way, or after downloading everything).
- **`0x80B21104`** explains what to try. **Free space a big upload seems to lose** is explained
  in the FAQ (it's the PS5's own reserve).
- **Connection screen:** a failed step shows its full message, and **Load elfldr first** is hard
  to miss.
- **Keep awake** covers every upload and install, Stream installs included.
- **Games cards** are larger, with Play and Close up front and the rest in one menu.

---

## 6.4.0

**Install is two tabs, links say what they ask of you, and Home tells you when something is
wrong.** Update the app; the helper only gets a small timing fix.

- **Install: Stream & install and Upload & install are separate tabs**, each saying when to
  use it. Progress stays in the queue and in Tasks when you open another screen.
- **Install from a link** shows the three ways side by side with what each one needs (this
  computer awake or not, disk space or not, where progress shows). The warning now matches
  the way you picked, and **Skip the certificate check** appears only where this computer
  makes the connection, and now really takes effect there. Picking a way also works again
  while a second console is open (the choices used to fight each other across consoles).
- **Name your links** (optional). The name shows in the queue, in Tasks and in recent links,
  so you can find and retry the right one.
- **"Stream through this computer" really streams through this computer**, so it works for
  links only this computer can reach. PS5 packages from a link are recognised as packages.
- **Archives:** install packages from a **.zip, .7z or .rar**, including multi-part RARs with
  a password. The archive can also come from download links, one per part.
- **Convert Games** (was Convert to FPKG) can also write a game folder as a **game image**
  (`.exfat`, or the smaller `.ffpfsc`) that ShadowMount+ mounts.
- **Health check on Home:** Home shows anything unhealthy for the selected console. The check
  now covers ports, the connection in both directions, the installer and the web/Docker
  setup. A **speed test** measures the real transfer speed to and from the PS5, and
  **Clean up** removes leftovers ps5upload made and no longer needs.
- **FAQ:** section tabs, topics, ranked search with excerpts, and a link to any answer.
- **Captures:** screenshots and video clips are one screen with two tabs. **Payloads** moved
  under Setup. The Saves automatic-backups card fits the page.
- **Plainer words:** Volumes says what the package-copy drive is for, and every screen's
  description says what it is and how to use it.

---

## 6.3.1

**"The PS5 declined the install" (`0x80B2116F`) is fixed.** Update the app; it sends its new
installer to the console by itself on the next install.

- **`0x80B2116F` was our bug.** The install request ps5upload handed the PS5 was a few bytes
  short, so the PS5 read leftover memory and sometimes took a full package for a patch. That
  refused every **Upload & install**, and made **Stream** installs fail at random after a few
  attempts. Measured on two consoles on FW 13.60: refused every time before, accepted every
  time after, including a 3.6 GB game installed over itself and its patch. FW 9.60, 11.20 and
  5.10 showed the same refusal and should be fixed by the same change; we could not test them.
- **Console tabs keep their screens:** switching to another console and back keeps what you
  typed, opened and loaded for each one (the last three consoles).
- **Volumes: "Kept by ps5upload"** lists the folders the app itself writes on each drive and
  how much they hold, with **Clean up** for temp and test files. Your package library and
  save backups are only opened from there, never deleted.
- **Play closes a running game first** from every Play button (Game hub, Game files,
  Backport, Convert), not only in Games.
- **Games:** a failed Download can be **resumed**, and a stopped or failed Move offers
  **Try the move again**.
- **Pairing (Android and desktop):** after **Resend helper** in the pairing dialog, the app
  waits for the PS5 to accept instead of asking once and leaving "not accepting new pairings"
  on screen. An app upgraded from 5.x is a new device to the PS5; this is the one-tap way in.
- **Remote Play:** how to unlock the PS5's own Remote Play setting with np-fake-signin v1.4.
- The on-console package server keeps its connections open and logs what the PS5 asked for,
  so a refused install can be read from a bug report.

---

## 6.3.0

**Switching screens no longer loses what you were doing.** Update the app; the helper is
unchanged apart from its version.

- **Screens keep their state:** going to another screen and back keeps what you typed, what
  you selected, open panels and where you had scrolled.
- **Operations keep running and stay visible** when you switch screens or console tabs:
  copying files into **Files** (drag-in, Add files, Add folder), downloading a link to the
  PS5, a game's Download and Move in **Games**, and **Send helper**. They also show in Tasks.
- **Resume a copy into Files** after you stop it, after it fails, or after the app closes or
  crashes part-way. What already reached the PS5 is kept, so Resume sends only the rest. A
  dropped connection is retried by itself, and the copy carries on when the PS5 comes back
  from rest mode.
- **Storage that adds up:** the PS5's internal drive holds back about a fifth more than you
  write (measured on two consoles). **Volumes** and the Upload screen now show what is likely
  to fit, and an upload over that says it **may not fit** but lets you go ahead. Only a real
  shortfall still refuses an upload. The FAQ explains it, and what fills "Other" on the PS5.
- **Play while another game is running** asks to close that game first, closes it, then
  starts yours. Before, the running game closed and the new one never started.
- **Clearer messages:** a game the PS5 refuses to start while kstuff is running points at
  ShadowMount+; Mount on an image ShadowMount+ manages says it mounts when the game starts;
  on a Mac, "No route to host" names the Local Network permission; "not accepting new
  pairings" has a **Resend helper** button.
- **Connections:** closing a package you viewed returns to the same folder.
- **Payloads:** ps5debug-NG is in the catalogue.

---

## 6.2.3

The 6.2.2 fixes, with a more reliable CI test run. No app or helper behavior changed.

---

## 6.2.2

**Fan control that respects the console, and a round of fixes from your reports.** Update the app and the helper together.

- **Fan:** the app now shows the temperature the console is really holding and its own
  setting, and has a **Use the console's own setting** button. Earlier versions treated 60 °C
  as the console's default; it is much higher, so any setting ran the fans harder than normal
  with no way back. A curve that never asks for full speed now leaves the fan to the console.
- **Convert to FPKG:** reads `.ffpfs` images and `.ffpfsc` files that hold one, including from
  the console.
- **Other payloads keep running:** connecting no longer replaces the console's loader on every
  app start, and never when doing so would stop kstuff or ShadowMount+. The auto-loader no
  longer runs its playlist twice in one boot.
- **Saves:** optional automatic backups of changed saves to a folder on your computer (Saves
  screen).
- **Front light and beeper:** beep the console, turn its light off or on, set its brightness
  (Hardware screen).
- **Link downloads to the PS5** no longer fail on a slow host.
- **"Why was this slow?"** names the network link instead of blaming console memory.
- **Installs:** an optional last resort for a console that cannot reach this computer
  (Settings → Beta features; off by default).
- **Uploads** are a little faster.

---

## 6.2.1

**Retrying a big file continues where it stopped.** Update the app and the helper together.

- **Retrying a single-file upload:** starting the same file again (Start, or adding it to the
  queue again) now continues the copy the PS5 kept, instead of asking for room for the whole
  file a second time while the partial copy still takes up that room.
- **Fan Curve:** the screen now says what it really sets. The PS5 has one fan setting, the
  temperature at which the fans go to full speed, and cannot follow a curve; the screen shows
  the temperature your points give.
- **"The PS5 declined the install":** now shows Sony's error code, so a report can say which
  refusal it was.

---

## 6.2.0

**Games launch again, and installs stop giving up early.** Update the app and the helper together.

- **Games that would not start:** since 6.0, games uploaded from Windows lost their run
  permission, so the PS5 refused them. Everything the helper writes is now readable and runnable
  (777), including its own folders. Games uploaded with 6.0–6.1.2 get a **Fix permissions**
  button, and Play repairs them by itself when it can.
- **"PS5 launcher returned 0x80940033":** now says what it means. If kstuff isn't running,
  the app tells you to load it; that error is not about the one game.
- **Installs:** a package the PS5 refuses from its own storage can always be tried again, and
  Stream is tried straight away instead of after a connection pre-check.
- **"The PS5 cannot connect to this computer":** failed queue items offer the Windows firewall
  fix in one click. The FAQ lists every port ps5upload uses.
- **Storage:** an upload you gave up on no longer leaves its half-written copy behind for good;
  the helper clears it after a week. If a drive runs out of room part-way through an upload, the
  app remembers how much that drive really holds, so the next upload that cannot fit is
  refused before it starts and Volumes shows the real "safe for new uploads" figure.

---

## 6.1.2

**Game folders upload all the way through.**

- **Uploads:** a folder with many mid-sized files could freeze part-way on the console
  (seen at about 13,000 of 35,000 files). Fixed in the helper, so update the helper too.
- **Errors:** when the console refuses a connection, the app shows the console's reason
  (for example, not paired) instead of "broken pipe".

---

## 6.1.1

**Smoother recovery after a stalled upload.**

- **Uploads:** an upload that stalls now releases the console's destination, so the retry
  resumes instead of being refused as busy.
- **Docker web UI:** can be served under a sub-path with `PS5UPLOAD_BASE_URL`.

---

## 6.1.0

**Files works like FileZilla.**

- **Files:** add whole folders, drag files and folders in from your computer, right-click
  any item (open, download, cut, copy, paste into, rename, copy path, delete), keyboard
  shortcuts, sort by name, size or date, and type a path to jump to it.
- **One console at a time:** the upload queue and Activity show only the selected console.
- **Re-pairing:** a console that got a new identity opens the "forget and re-pair" dialog
  instead of retrying for 20 seconds.
- **Fixed:** a resumed zip download from the console could fail on a file that was already
  complete; a connection could drop right after it was made on a busy console; a stopped
  console-to-console copy could leave work running in the background.

---

## 6.0.0

**One encrypted connection for everything (AVA1).**

**Update the app and the helper together.** 6.0 uses a new protocol, AVA1, on one port: **9120**.
Ports 9113 and 9114 are gone, so allow only **9120** and **9021** (your ELF loader) in a
firewall. A 6.0 app cannot use a v5.41 helper (or the reverse); the app offers **Update the
helper** and replaces an old one in one click.

- **Pairing:** a helper the app launched pairs by itself; otherwise confirm the 6-digit code
  shown on the console once.
- **Uploads resume** after a dropped connection, a helper restart or rest mode, from what is
  already on the console.
- **Out of space is said up front:** a job that will not fit is refused in seconds, and a retry
  counts what is already there (#365).
- **Convert reads games from the console** without ftpsrv (#351).
- **7z and RAR uploads resume;** a multi-package RAR installs base, then patch, then DLC.
- **Links:** a link that serves a .pkg installs, and any other file can be downloaded to a console folder.
- **Progress and cancel** for copy, paste and Add files; the web UI keeps an upload running when
  the tab closes.
- **Installs:** a package the PS5 refuses from its own storage offers **Retry with Stream**.
- **Fixed:** cheats toggling and names (#373), fan curve at 100% (#354), Windows sleep after a
  transfer (#360), Windows installer updates (#348), game files offered as packages (#349),
  Docker "Permission denied" (#361), fpkg output path (#364), macOS 11 white screen (#352),
  payload build for FW 13.60 (#341).
- **Removed:** the "Parallel upload streams" setting; AVA1 picks lanes itself.
- **Thanks** to mrnpc336 (Persian), GriefNorth (NixOS docs), nopoz (`PS5UPLOAD_BROWSE_ROOTS`),
  intelp917-crypto (queue size chip) and lowbit (#360).

| Measured on two PS5s, gigabit | 6.0 | 5.41 |
|---|---|---|
| 4 GiB file, internal SSD | 105-108 MB/s | 108-111 MB/s |
| Real game, 7 GiB, 1,018 files | **108 MB/s** | 88 MB/s |
| Resume after helper killed | **94-97 MB/s** | 66-68 MB/s |
| 2,000 tiny files to USB | **446 files/s** | 330 files/s |
| 2,000 tiny files to internal SSD | 192-235 files/s | 260-327 files/s |

**Environment variables:** `FTX2_*` settings are now `PS5UPLOAD_*` (old names work for this release only).

**Known limitations:** tiny files to the internal SSD are slower than 5.41; the compressed zip
download cannot resume.

## 5.41.0

**Installs that the PS5 used to decline now go through.** On FW 13.60 the
console refuses a package it serves to itself — every "Upload & install",
every install from a USB drive, every install from the phone app — with
"The PS5 declined the install" (0x80B2116F), especially when the app was
already installed. ps5upload now notices that refusal and serves the same
package to the console itself, which the console accepts. Nothing to set;
it happens inside the same install. Tested on a 13.60 PS5 Pro with stream,
Upload & install (fresh and over an installed app) and USB.

- **Fake packages do work above FW 11.60.** 5.40.0 said they didn't; that
  was wrong — PS4 and PS5 fake packages install and start on 13.60. The
  warnings are gone from Install Package, Games and Convert.
- **Folder games register on FW 13.60.** Sony removed the call we used; we
  now use the one that's still there, and uninstalling a folder game no
  longer leaves hidden entries behind.
- **Payload Manager as a backup loader.** When the console's ELF loader on
  port 9021 stops answering (the stock elfldr wedges easily), ps5upload
  starts its installer — and puts its helper back after a disconnect —
  through itsPLK's Payload Manager, and replaces the stuck elfldr with its
  own fixed one. Your Payload Manager list is never touched.
- **Firewall problems are named in seconds.** Before a stream install the
  console checks it can reach this computer; if it can't, you're told why
  (a firewall dropping the connection, or a network that keeps devices
  apart) instead of waiting 30 seconds for "The PS5 declined the install".
- **The phone app can stream installs.** It now serves the package to the
  PS5 directly, the same way the desktop app does.
- **A clearer "installing from the PS5's storage was refused" message**,
  pointing at Stream & install, instead of "The PS5 declined the install".
- **Setup won't load kstuff twice.** The setup wizard skips payloads that
  are already running and has a **Send only ps5upload** button for consoles
  that load kstuff themselves.
- **A remote engine reads the engine's files.** With the desktop app pointed
  at another machine (a homelab, say), file pickers browse that machine's
  disk, and **From this device** uploads a package to it first.
- **The app reaches its engine even behind a proxy.** A proxy set in the
  environment (common with VPN tools) no longer swallows the app's
  connection to its own engine; errors now say what actually failed.

**The Docker images work out of the box.** The 5.40 images built fine but
had never been run in CI, and it showed:

- **Uploads work.** The image had no writable `/tmp`, so uploading a package
  through the web UI failed with "Permission denied" (#346). It now has one.
- **The engine can save its state.** Saved servers, install history and the
  artwork cache now live in `/data` (the engine's home). Put a volume on it
  so they survive upgrades: `-v ps5upload-data:/data`. This also works when
  you run the container as another user (`user: "1000:1000"`).
  `PS5UPLOAD_DATA_DIR` is not needed.
- **A clear "not allowed" message.** A request from a computer that isn't
  allowed used to get a bare `403 loopback only`. It now names the address it
  refused and the setting to change. `PS5UPLOAD_ALLOW_IP` also takes a whole
  network now, e.g. `192.168.1.0/24`, so phones and laptops that change
  address keep working.
- **Stream installs on a server.** The ready-made
  [`engine/compose.yaml`](engine/compose.yaml) uses host networking, which
  stream installs need: on Docker's default network the PS5 can't reach the
  engine to download the package. The engine now warns about this when it
  starts, instead of letting every install fail.
- **A built-in health check,** so Docker and Compose can tell when the engine
  is up.
- **Every release is now started and tested in CI** before the images are
  published.

Coming from 5.40? The `TMPDIR` / `HOME` workaround from the FAQ can be
removed after updating.

---

## 5.40.0

**Refreshed for FW 13.60.** Tested on two consoles running 13.60 (a launch
PS5 and a PS5 Pro): uploads and downloads at full speed, folders and .zip
files, file management, mounting disk images, save backups, hardware
readings and every screen in the app.

- **Games lists your apps again.** On 13.60 the Games screen was empty: apps
  installed by homebrew installers (Payload Manager, Shadow Mount+, WebKit
  Autoloader…) keep their details somewhere the list didn't look. They now
  show up with their names and icons. Menu entries and preinstalled tiles
  that were never downloaded are left out.
- **Honest about fake packages above FW 11.60.** Fake-package support
  (kstuff's FPKG build and a53_ppr_install_fast.elf) only exists up to FW
  11.60 so far. On newer firmware, Install Package says so up front instead
  of listing payloads that don't exist for your console, Convert warns
  before you spend time building, and Games no longer claims installs are
  good to go.
- **A launch that didn't happen is no longer reported as a success.** When
  the console refused to start an app, the app still said "launched". It
  now checks the app is actually running and shows the console's refusal.
- **File names inside .zip files keep their characters.** Names in other
  languages (名前, é, …) were garbled on upload, because most zips mark them
  as UTF-8 only implicitly. File contents were never affected.
- **Backing up an empty save no longer leaves an empty backup** in the list.
- **The app reopens where you left off.** This had quietly stopped working
  when Home became the start screen. Opening or refreshing What's New by its
  address also no longer jumps back to the previous screen.

**Known issue on FW 13.60: waking the console from rest mode doesn't work
yet.** The console refuses Remote Play when the signed-in account is an
offline-activated one, and network wake depends on Remote Play — Sony's own
Remote Play app can't wake it either. Being worked on.

---

## 5.39.1

- **Activating an offline account works again in the desktop app.** It
  failed every time with "invalid type: string … expected u64": the account
  id is sent as text (a 64-bit id doesn't fit a JavaScript number), and the
  desktop app still expected a number. The web UI was not affected.

---

## 5.39.0

**Cheats, redesigned around your games.**

- **Start from your game, not a file name.** The Cheats screen now lists the
  games on your PS5 with their covers, grouped by what you can do next:
  **Playing now**, **Cheats ready**, **Cheats to download**, and (folded away)
  games nobody has published cheats for. Each game shows how many cheats
  exist for it, and whether any are made for the version you have.
- **Game details.** Pick a game to see its cover, version, size, install date,
  when it was last opened, and its content ID.
- **Downloading is obvious.** Every cheat file has its own **Download**
  button, with the one made for your installed version first and marked
  **Your version**. If nothing matches your version, the screen says so and
  warns that cheats for other versions usually do nothing or crash the game.
- **Switch cheats on in the same place.** Once downloaded, the game's cheats
  appear as switches right above. The screen now says up front that the game
  has to be running for them to work, instead of failing when you try, and
  warns when your cheats were made for a different version.
- **The cheat engine explains itself.** The bar at the top says whether it
  is on, what is running, and that it turns on by itself when you switch a
  cheat on.
- **Browse all cheats** (for games that aren't on this PS5) is now a
  labelled button instead of a small icon, and shows covers too.
- A three-step guide shows until your first download.

**On-screen messages can be marked read.**

- Every message on the PS5 on-screen messages screen used to show as unread,
  with no way to change it. Each one now has **Mark read** / **Mark unread**,
  and there is **Mark all as read**. The choice is remembered per console.

---

## 5.38.0

**Install queue: everything about an install, in its own row.**

- **The running install shows its own progress.** Phase (copying,
  sending to the PS5, installing on the PS5), a progress bar, bytes done
  of total, speed and time left now sit inside the item being installed,
  instead of in a separate line further down the page. A link install
  shows both speeds: downloading from the link and sending to the PS5.
- **What it's waiting on is said in the row.** "Waiting for the PS5 to be
  ready", "Verifying the installed package" and similar notes appear
  under the bar, and before the first numbers arrive the row says it is
  getting ready instead of showing a stuck 0%.
- **Grouped the way you read it.** The queue is split into **Now**, **Up
  next** (numbered in the order they will run: base game → update → DLC)
  and **Finished** (failures first). The header shows only the counts that
  matter, e.g. "1 in progress · 1 waiting".
- **Tidier rows.** Waiting rows are compact, with move up/down only where
  a move is possible. Updates and DLC are labelled, and a finished install
  says how big it was plus any closing message from the installer.
- **Less repetition on the Install page.** A stream or link install's
  result is shown only on its queue row, not in extra cards as well. The
  page now reads top to bottom: queue, link install, USB drives, options,
  then notes. The fake-package (FPKG) checklist folds away until you open it.
- Works on phone-width screens too: titles wrap instead of being cut to
  one letter, and the percentage moves next to the phase label.

---

## 5.37.2

- **No crash screen after an update.** A web UI tab left open while the app
  was updated could crash when you opened a screen (for example Files) —
  "Importing a module script failed". The page now reloads once and opens the
  screen from the new version.
- **FAQ and What's New** load again when running the app from source.
- Building from source (`make run-client`, `make run-android`, …) no longer
  reinstalls the client's packages every time, which broke a dev app already
  running.

---

## 5.37.1

(5.37.0 was tagged but never published; everything it had is here.)

**No more loading elfldr again.**

- The stock elfldr on port 9021 could get stuck for good when a connection
  dropped mid-send — Wi-Fi hiccups, a computer going to sleep, or the PS5
  entering rest mode — and then ignored everything until you loaded it
  again. ps5upload now carries an elfldr that recovers by itself, and
  swaps it in whenever the console's helper comes up. (Only the standard
  elfldr is replaced; any other loader on port 9021 is left alone.)
- The app no longer sends into a stuck loader: it waits for one that is
  recovering, and says plainly when elfldr needs loading again.

**Add several games at once.** (#335)

- **Upload several sources together.** Pick several files or folders, drop
  several at once, or use **Add games from a folder…**: they appear in a
  review list that checks each one, shows where it will land and flags
  problems, then queues them all with one button.
- **Tick several in the in-app browser.** In the browser build, on Android and
  when browsing a saved server, the file browser now has checkboxes that stay
  ticked while you move between folders, and an **Add N** button.

**Nothing hidden behind More.**

- **The sidebar lists every screen**, in its sections, from the first launch.
  Hover a screen to hide it; fold a section you don't use. Hidden screens come
  back from **More**, where each has a show/hide switch. (Favorites are
  retired: starring screens is no longer needed to reach them.)

**Convert, more ways.**

- **A convert queue.** Queue several games; they're converted one after
  another, and each finished package can go straight to the console's install
  queue.
- **More sources.** Convert from a `.zip`, `.7z` or `.rar` (including a
  password-protected or multi-part `.rar`), from a `.ffpfsc` image, or straight
  from a game on a saved server or on the PS5, without copying it first.
- **Convert & replace.** Swaps a game dump on the console for its package: the
  dump is set aside, the package installs, and the dump comes back if anything
  fails.
- **Game language.** For a game that stays in English on a console set to
  another language, Convert can declare one language in the package. Most
  games follow the console's language and aren't affected.
- **Closer build times.** The time on each compression level now covers the
  whole build — compress, write and verify — using measured drive speeds,
  instead of the compression step alone (which read 17 minutes for a 71-minute
  build). It can still read short for a game the computer read very recently,
  while that game is in the system's file cache.

**Stream & install first.**

- **Stream & install** (renamed from Stream install) is now the main way to
  install: it's the first, highlighted button on Install Package, dropping a
  package onto the screen streams it, and a .pkg picked on Upload offers it
  as the recommended route. Nothing is copied to the PS5 first.
- **Upload & install** (renamed from Add package) copies the package to the
  PS5 first, for when the console can't reach this computer.

**See what a package is before you install it.**

- **Package viewer.** Click **View details** on a package in Install Package,
  or on Upload's package card, to see its cover, version, region, minimum
  firmware, SDK and build date, the update's "What's new" notes, and every
  field in its PARAM. It also says plainly whether this PS5 can run it,
  whether it's already installed (and if this one is newer or older), and
  whether it fits. Works for .pkg files (including split sets), .exfat and
  .ffpkg images, and game folders.

**One queue for each console.**

- **Queue stream installs.** Stream installs, links, library installs and
  External Packages now all go into the console's queue and run one after
  another — no more "Another install is in progress", and a running install
  no longer greys out the buttons for the next one. A game's update and DLC
  always install after the game itself, whatever order you queue them in.
- **See the queue where you install.** Install Package shows the console's
  queue at the top: what is installing, and each waiting item's place in
  line. The console tab shows how many items are waiting.
- **Retry via upload.** If the PS5 can't reach this computer for a stream
  install, its queue row offers to upload the package and install it instead.
- An install that was running when the app closed is never re-run by itself —
  check the game, then retry if needed. Queued links aren't saved to disk.

**Package viewer, everywhere.**

- The viewer now has **Files**, **Images** and **Related** tabs, and opens
  packages and games on a saved server or on the PS5 as well as on this
  computer — from Install Package, Upload, Convert, the queue, File System,
  the server browser, or by dropping a file on the app.

**Fixes.**

- Retrying an interrupted single-file upload could write past the end of the
  file; it now resumes exactly where the PS5 left off.
- Uninstalling a game folder the app registered no longer leaves it listed
  in Games.
- Force-quitting or crashing the desktop app no longer leaves its engine
  running and holding its port.
- A save backup folder (such as `PPSA17221.bak`) shows its game's icon and
  name.
- Every screen uses the same layout, buttons never squeeze their labels, and
  phones wrap long titles and button rows.
- Section headers, tabs and small buttons show at their intended size; they
  were all drawn at body-text size.
- The web UI Docker image builds again (its FAQ and Changelog screens were
  missing from the build).
- In the browser build, the FAQ and changelog load, and options a web page
  can't provide are hidden.

---

## 5.36.0

**Choose which drive install packages are kept on.**

- **Keep packages off the internal drive.** In **Volumes**, press **Use for
  packages** on a drive and uploaded install packages are kept there (in
  `ps5upload/pkg_library` on that drive) instead of filling internal storage.
  The choice is remembered for each console.
- **Always a safe fallback.** If the chosen drive isn't connected, packages go
  to internal storage, and the app tells you.
- **One list for every drive.** Install Package lists packages from all your
  drives and shows which drive each one is on, and External Packages no longer
  lists them a second time.
- **A stalled install no longer blocks the next one.** If the console stopped
  fetching a package partway, every retry used to fail with "an install is
  already in progress" until the helper restarted. Retrying now works straight
  away.

---

## 5.35.0

**One install path for everything, and Convert can install either way.**

- **Every install now goes through one engine route and PS5Upload's own
  installer.** Stream installs, upload & install, links and server sources
  all report the same progress and the same result, and an install is only
  called finished once the console has actually pulled the whole package.
- **Convert to FPKG, then choose how to install.** After a conversion you get
  **Stream install** (straight from this computer) or **Upload & install**
  (copied to the PS5 first, for when the console can't reach this computer).
  A failed install offers both.
- **Clearer failures.** When the PS5 can't reach this computer, or its proxy
  setting blocks the stream, the app says so and suggests Upload & install —
  in your language.
- **More reliable installs.** A failed stream no longer blocks the next one, a
  reinstall of the same package works straight away, an installer that is
  shutting down gets replaced instead of trusted, and installing no longer
  restarts the helper.
- **Fully translated.** Every screen, including Convert, Backport and
  Connections, is now translated in all 19 languages.
- A PS4 package is now labelled as a PS4 package on the Upload screen.

**Our own package installer.**

- **PS5Upload now ships its own on-console install daemon** (`:9115`) in place
  of the third-party DPI daemon it used before. It runs alongside the helper,
  and for an "upload & install" it serves the staged package to the console's
  installer over a local connection — the same path a stream install uses — so
  both routes now behave the same.
- **The etaHEN `:12800` install bridge is no longer used**; every console
  installs through our own daemon, for consistent behaviour everywhere.

**Convert to FPKG compresses, like Sony's own packages.**

- **Compressed packages.** Converted games are Kraken-compressed, the format the
  PS5 decompresses in hardware. Spider-Man 2 comes out within a few percent of
  Sony's own package size.
- **Choose Fast, Balanced or Smallest** in Convert. Balanced is the default;
  Fast is about four times quicker for a slightly bigger package.
- **Converting needs about the package's size free,** not twice the game: the
  compressed data goes straight into the package.
- **Games that need `ampr_emu.index` get one made for them.** No more copying it
  from another release. Large games that need it are also detected reliably now.
- **An install keeps going if the app restarts** while the PS5 is still
  downloading the package.
- Free space is checked on Windows too.

---

## 5.34.0

**See every install's progress, and a big step for game conversion.**

- **Link installs show their progress.** "Download through this computer" now
  shows a progress bar, download speed, time left and a Cancel button from the
  start, instead of nothing until the download finished. Stream installs show
  time left next to their speeds, and "Let the PS5 download it" now appears in
  Tasks.
- **Clearer stream-install error.** When the PS5 can't reach your computer, the
  app now says so and suggests what to check (firewall, VPN, same network),
  instead of always blaming the proxy.
- **Convert to FPKG (beta) uses a new package layout** that got a converted game
  playing in testing. Packages are uncompressed for now, so they're about the
  size of the game, and converting needs about twice that free. Games that need
  an `ampr_emu.index` file get a warning if it's missing.
- **Using an autoloader or PLDMGR?** Put **elfldr first** in its list, before
  ps5upload.elf. Without it, ps5upload connects and then drops within seconds.
  The Connection screen now says this too.

---

## 5.33.3

**Fewer disconnects.**

- **Fixed: the connection dropping and not coming back.** When the PS5 cut off
  the helper's network, the helper stayed half-running and the app could not
  reach it. It now shuts down cleanly so a fresh one can start.
- **Fixed: the helper being started twice.** The app could send it two at once,
  and the two knocked each other out. It now sends one at a time.
- **Fixed: the app restarting a helper that was still running.**
- **"Check" on the Connection screen** no longer reports an error when the
  helper is already connected (some loaders, like pldmgr, close port 9021).

---

## 5.33.2

**The helper no longer drops the connection a few seconds after you start it,
installing straight from a link works, and you can now install directly from a
network share.**

- **Fixed: "connects, then disconnects as soon as I click anything."** When
  the PS5 returned an unusual network error, the helper quietly stopped
  accepting connections while still running — so the app showed it as gone
  until you started it again. It now recovers on its own and keeps going. This
  affected every recent version, not just the newest ones.
- **"Let the PS5 download it" now works.** It wasn't starting the PS5's
  installer service first, it said "sent" even when the PS5 had refused the
  link, and the PS5 can't take links longer than 127 characters — which most
  library links are. All three are fixed: a long link now goes through a short
  address on this computer (keep ps5upload open until the PS5 finishes).
- **New: install straight from an SMB / network share.** Pick a package in the
  SMB browser and choose Install on PS5 — it streams from the share into the
  PS5, with nothing copied to your computer or the console first.
- **Better bug reports when the helper keeps dying.** They now include the
  helper's own logs even if it crashed just before the report was made, and
  say which step it stopped responding on.
- **Android:** the bottom tabs are no longer hidden behind the gesture bar.

---

## 5.33.1

**Installing from a link is much faster, there is now a third way to do it,
and "skip the certificate check" actually works.**

- **Links install about 65% faster.** Measured installing a 101 GB game: 108
  MB/s, against 65 MB/s before, and it no longer slows to a crawl part way
  through. ps5upload was getting in its own way — dropping and reopening
  connections that were already fast, fetching the same piece of the file over
  and over, and piling on more connections when the site was already
  struggling. It now downloads about as many bytes as the game actually is,
  instead of roughly six times that.
- **New: download the package first, then install it.** The third choice
  alongside letting the PS5 fetch the link and streaming it through this
  computer. It is the one to pick when a link keeps dying part way through:
  the download finishes on its own and can be retried by itself, and the
  install afterwards never touches the internet. It needs room on your disk
  for the package; the other two do not.
- **"Skip the certificate check" was doing nothing.** Ticking it made no
  difference — the setting never reached the downloader. Fixed, and checked
  against a server with a self-signed certificate: off it refuses, on it
  downloads. It still applies only when this computer is downloading, since
  the PS5 checks certificates itself.
- **A clearer message when the PS5 refuses a link.** The console's installer
  will not accept a link longer than 127 characters, and many library links
  are longer than that. It used to say something about re-adding the package
  to your library, which made no sense for a pasted link. It now explains the
  length limit and points you at the two options that do not have it.
- Cancelling a link download now deletes the half-finished file instead of
  leaving something that looks like a real package.
- For developers: the app can be built and smoke-tested on a headless Android
  emulator, so Android changes no longer need a phone plugged in.

---

## 5.32.0

**You now choose how an install from a link downloads: let the PS5 fetch it
itself, or have this computer fetch it over many connections.**

- **New: let the PS5 download the link itself.** ps5upload hands the console
  the link and steps aside — this computer sends nothing after that, so you
  can close the app. On a quick or nearby link this is the fastest option:
  measured at 114 MB/s installing a 101 GB game from a local server. The PS5
  has to be able to reach the link itself, and it only opens a couple of
  connections, so it is not the best choice for a slow or distant one.
- **Downloading through this computer is still the default, and got faster.**
  It now opens more connections when that actually helps and fewer when the
  site pushes back, instead of always using eight — and keeps fetching ahead
  instead of pausing every time the PS5 does.
- **New: skip the certificate check**, for your own server or a site whose
  certificate has expired. Off unless you turn it on, per install, and only
  when this computer is downloading — the PS5 checks certificates itself.
- Both choices are remembered per console, and explained in your own language.
- **A dropped connection no longer restarts itself.** If your auto-loader was
  set to send ps5upload's own helper, it could knock out the copy already
  running and then do it again. That is now refused, with an explanation.
- **Problem reports are far more useful.** An unreachable console used to fill
  the log with the same line dozens of times, and the PS5's own log could come
  back with two messages shredded together. Both fixed, and reports now record
  which server a link came from and how far away it is.

If your link installs are still slow, the limit is the site you are
downloading from. We measured one that gives every connection the same small
share no matter what, and nothing on our side changes what a server is willing
to send.

---

## 5.31.4

**Faster installs from a link when the file host is throttling, honest
progress for "Upload and install", and a data-loss guard that was not
arming on the link path.**

- **Installing from a link no longer runs at the speed of its slowest
  connection.** We fetch a package in eight parallel connections. Some file
  hosts serve one of them quickly and throttle the rest, and we used to give
  each connection a fixed share and wait for all of them — so a connection
  that finished in a second then sat idle for twenty while a throttled one
  crawled. Connections now pull work from a shared queue, so a fast one keeps
  going instead of waiting. On the measured pattern that is about 4x.
- **A connection the host has throttled is now dropped and reopened**, which
  is what a download manager does and a normal HTTP client does not. Some
  hosts slow a connection permanently once it has carried enough data.
- **A host asking us to slow down no longer fails the install.** A "too many
  requests" reply was treated as a dead connection, retried four times in a
  second and then given up on. It now waits as long as the host asks.
- **"Upload and install" shows real progress.** It reported 0 bytes and 0%
  for the entire install — for hours on a large game — while the PS5 was
  installing perfectly. It had no way to identify the package it was
  watching. It now shows GB, speed and time remaining like every other
  install.
- **Installs show the download and the send speed separately**, so when one
  is slow you can see which. The "PS5 is installing" stage shows GB done,
  speed and time remaining too, instead of a bare percentage.
- **Fixed a way to lose an installed game.** A PS5 patch installed from a
  link was labelled as a PS4 full game, which stopped the safety check that
  keeps a patch from overwriting its base game. A patch shares its base's
  identity, so that check is the only thing standing between a failed patch
  and a deleted game.

Verified on a real console: a 101 GB PS5 game installed from an http link at
about 103 MB/s — the speed of the network link itself — and launched. If your
own link installs are still slow, the limit is the file host, not ps5upload:
the same package over a fast link saturates the connection.

---

## 5.31.3

**Installing from a link was many times slower than it should have been.
Fixed, and installs now tell you what they are actually doing.**

- **Install from http/https was crawling.** Every chunk we requested opened a
  brand-new connection to the server instead of reusing the one already open.
  A 3 GB install made around 800 of them, and each one had to start from
  scratch and get up to speed before being thrown away — so it never reached
  full speed at all. One user measured 1.9 MB/s in ps5upload while a download
  manager pulled the same file at 40-50 MB/s on the same connection. Fixed.
  How much faster depends on your distance to the server, but it should be a
  large difference.
- **Installs now show download speed and send speed separately.** A link
  install has two halves — fetching the package to your PC, and feeding it to
  the PS5 — and one combined number could never tell you which was slow.
- **The "PS5 is installing" stage now shows real progress.** It was a bare
  percentage, and the speed it did show sat at 0 for that whole stage because
  it was measuring the wrong thing. It now shows GB done, actual speed, and
  time remaining, the same as the transfer stage.
- Time remaining is shown for both stages, and left out entirely when there
  is no reliable speed to estimate from rather than showing a made-up figure.

---

## 5.31.2

**Honest status for installs we can't confirm, and the payload finally gets
its own name on the console.**

- **Your payload really does have its own name now.** 5.31.0 said this was
  done. It wasn't — checked on a real console, ps5upload was still listed as
  the generic `payload.elf`. Only one of its ~16 threads had been renamed, and
  the console shows whichever thread it feels like. All of them are named now,
  and it reads `ps5upload.elf`. This also repairs the cleanup that reuses that
  name: ps5upload can once again spot and clear a stuck copy of itself on
  reconnect, while leaving other homebrew on the console alone.
- **An install we can't confirm no longer says "Cancelled".** Nothing was
  cancelled — the PS5 took the package and is very likely still installing it.
  Those rows now say **Unverified**, in every language.
- **The Recheck button now appears when you need it.** If a console was busy
  transferring something else, the automatic re-check politely waited its turn
  — forever — and the row never offered you the manual Recheck. It now hands
  the row over on time.
- **No more "ps5upload keeps checking" when it can't.** For a package with
  nothing to identify it by, that message appeared next to a row that had just
  closed. It now says what's actually true.
- Verified on real hardware: a 101 GB PS5 game and an 80 GB PS4 game with its
  patch, both installed end to end at around 100 MB/s.

---

## 5.31.1

**Fixes the Android build, which 5.31.0 broke.**

- **The Android app failed to build in 5.31.0.** The link-install readahead
  added in 5.31.0 called into a module the Android build deliberately leaves
  out, so the APK never got made — 5.31.0 shipped desktop builds only. Fixed,
  and verified against the Android target this time.
- No behaviour changes on desktop; 5.31.0's fixes are all still here.

---

## 5.31.0

**The helper no longer dies during installs, a slow install is no longer
reported as a failure, and link installs got faster.**

### The helper crashing during a PKG install

- **Fixed.** ps5upload asked the PS5 how an install was going, roughly once a
  second. That question kills the process that asks it — measured on two
  consoles against an otherwise identical build. If your helper went down every
  time you installed a package, this was why. It no longer asks.
- **Your payload now has its own name on the console.** It used to run as
  `payload.elf`, the same generic name every payload gets — and several PS5
  tools shut down "their" previous copy by that name. It is now `ps5upload`, so
  nothing else mistakes it for its own.
- **A helper that was killed or crashed now says so on the next start**, instead
  of leaving you to guess.

### "Was not verified as installed"

- **A big install is no longer called a failure while the PS5 is still working
  on it.** A 40 GB game routinely keeps installing after the transfer ends;
  ps5upload was giving up after three minutes and showing a red error for
  installs that went on to succeed.
- **It now keeps checking in the background** and marks the install done when
  the game actually registers — with a **Recheck** button if you want to look
  again yourself. The package is kept until it is confirmed, as before.

### Installing from a link

- **Faster.** The download now runs ahead of the console instead of waiting for
  it, so your connection stays busy rather than stopping at every chunk.
  Expect a few times quicker; the ceiling after that is the PS5's own
  installer, not your line.

### Also

- **Hungarian.** Thanks to the request in #326 — machine-translated for now and
  not yet checked by a native speaker, so corrections are very welcome.
- **Fixed a message that read "reboot dispatched to reboot"** instead of naming
  your console. It was wrong in English and in all 19 translations.
- Dependency updates.

---

## 5.30.0

**Install a game straight from a link, at your line speed — and a fix for
installs that died halfway.**

### Install from an HTTP(S) link

- **Paste a direct package URL and install it, with nothing staged anywhere.**
  Install Package has a new link field. No copy lands on your PC and none on
  the console, so a 100 GB game no longer needs twice its size free — only the
  space the installed game itself takes.
- **The download is parallel, so it runs at your line speed.** ps5upload
  fetches the link over several connections at once (eight by default) and
  feeds the bytes to the PS5 over your network. Handing the URL to the console
  instead — what other tools do — leaves Sony's single-stream downloader in
  charge, which is why those top out around 5-10 MB/s on a gigabit line.
- **The link is identified before anything starts.** ps5upload reads a few
  byte ranges to name the title, its content id and its exact size, so a share
  page or a non-package file is rejected up front instead of after an hour.
- **Dropped connections are resumed, not restarted.** A connection that dies
  partway through re-requests only the missing tail, and any forward progress
  refreshes the retry budget — a lossy mirror still finishes.
- **Your PC has to stay awake and connected** for the whole install, since it
  is the one doing the downloading. The URL is never written to logs, task
  records or diagnostic bundles, so a signed download token stays private.
- Tuning, if you need it: `PS5UPLOAD_URL_THREADS` (default 8),
  `PS5UPLOAD_URL_WINDOW_MB` (32) and `PS5UPLOAD_URL_CACHE_WINDOWS` (4). Memory
  use is roughly window × windows, so about 128 MB at the defaults.
- Not available in the Android build, which deliberately ships without an HTTP
  client.

### Large installs (the "it fails halfway" / "lost connection" reports)

- **A big package is no longer truncated mid-request.** The package host capped
  every response at 16 MiB and expected the console to ask for the rest. Sony
  doesn't: it reads a package's trailing metadata in a *single* request whose
  size grows with the package, and it never re-requests the part it didn't get.
  One user's 121 GB install asked for **249.6 MiB in one range** and was refused
  with `0x80b211cd` immediately after our 16 MiB answer; another report shows
  **718** truncated requests. Small packages stay under the cap — which is
  exactly why installs "worked with small files and failed with big ones".
  Responses are now streamed in bounded chunks, so any range is served whole
  without the engine holding it in memory.
- **A long install no longer has its session pulled out from under it.** The
  package host expired sessions 2 hours after they were *created*, regardless of
  whether the console was still downloading. A 200-300 GB game on a modest
  connection runs well past that, so the console's next request got
  "no such install session" — the dropped/lost connection people reported.
  Expiry is now measured from the last sign of life, so an install that is still
  moving is never reaped, while genuinely abandoned sessions still are.
- Verified on hardware: a 250 MiB single range now returns complete and
  byte-identical to the source, and full installs still complete and register.

### The FPKG builder warns about an AMPR title before you build it

- **Convert to FPKG now flags a game that needs `ampr_emu`.** A title whose
  `eboot.bin` imports `libSceAmpr` packages and installs perfectly well, and then
  will not start unless `ampr_emu` is loaded on the console — which looks like a
  broken package rather than a missing dependency. The readiness report names it
  before the build, alongside the checks already there. It is a warning, not a
  block: you can still build it, you just know what it will need.

### A warning before you install a package the console won't run

- **Packages are now checked for a DRM type the PS5 refuses to start.** A title
  dumped from a disc or store install keeps the DRM type it shipped with, and a
  package built from that dump as-is installs and then won't launch. The parser
  now flags a `param.json` whose `applicationDrmType` isn't `standard`, and the
  package's row shows a "check package" badge explaining the fix — so you learn
  before spending an hour uploading and installing, rather than meeting a bare
  Sony error code afterwards. It stays a warning: you can still install it.

### "It says error, but my PS5 installed it fine"

- **The post-install check no longer gives up after 3 minutes.** After the PS5
  accepted a staged install, ps5upload looked for the finished package for a
  flat three minutes and then reported the install unverified. A large title
  cannot finish writing in that time, so the app showed an error for an install
  the console went on to complete — and, because an unverified install keeps
  its staged copy, left a package behind to delete by hand. The check now
  watches the title's files grow and waits as long as the PS5 is still writing,
  giving up only after three minutes of no movement at all. A stalled install is
  still caught just as quickly as before.
- **Watching a running install is no longer capped by the clock.** The same fix
  applies to Stream installs: the three-hour watch window now restarts on every
  bit of progress, so a 200-300 GB title on a modest connection is followed to
  the end instead of being abandoned as unverified while it is still going.
- With verification now succeeding, "Auto Delete after installation" cleans up
  the staged package as it always should have.

### Installs stop disturbing your loaded payloads

- **If your console already runs etaHEN or elf-arsenal, ps5upload now uses its
  installer bridge** (the "DPI v2" listener on port 12800) instead of sending
  its own DPI payload. That send is the fragile part of a Stream install: it
  needs the payload loader alive on :9021 and it **replaces the running
  ps5upload payload** for the duration. When a bridge is there, nothing is
  sent, nothing is displaced, and a carefully built stack of payloads keeps
  running through the install.
- **We no longer "restore" a payload we never replaced.** The restore ran
  unconditionally at the end of every stream install, so even a run that sent
  nothing re-pushed the payload to the loader — exactly the disruption the
  bridge avoids. It now runs only when something was actually swapped.
- The install result says which bridge handled it, and a completed install
  tells you when your payloads were left alone.
- If the loader is closed and no bridge is running, the error now says that
  running etaHEN or elf-arsenal is a way out, instead of only offering a
  loader reload.

### Stream installs that failed halfway

- **The package host now sends a `Last-Modified` validator.** Sony's downloader
  only advances to the next chunk against a response it considers cacheable, so
  without it a transfer could simply stop partway through with no error that
  pointed anywhere. This is the most likely cause of the "always fails halfway"
  reports on 5.29.0 and affects every Stream install, not just link installs.
- **A rejected byte range now answers with `Content-Range: bytes */<size>`**, as
  the HTTP spec requires, so the console can re-derive the real size and retry
  instead of dead-ending.

## 5.29.0

**Bug reports stop leaking your network, and a conversion survives leaving the
page.**

### Bug reports redact the logs, not just the summary

- **"Redact IP addresses" now covers every text file in the zip.** It used to
  apply only to the structured fields in `report.json`, so the engine log,
  the payload logs, crash reports, klog and syslog went in verbatim — a
  connection error reading `connect 192.168.1.50:9021 refused` published the
  full address anyway. Every textual entry is now redacted as the archive is
  written, on desktop and in the self-hosted browser build alike.
- **Addresses are hidden completely** (`<IPv4>`, `[<IPv6>]`) instead of being
  shortened to `192.168.X.X`, which still identified the network. Ports and
  surrounding punctuation are preserved so the logs stay readable.
- **Screenshots are still not scrubbed, and cannot be automatically.** The
  page now says so next to the option rather than implying the zip is clean.

### Convert to FPKG

- **A conversion no longer dies when you navigate away.** The job always ran
  to completion in the engine; what stopped was the page polling for it, so
  the result vanished with the screen. Tracking now lives outside the page,
  and finishing or failing raises a notification that links back to Convert.
- **You can pick the output folder**, including browsing the engine host's
  disk in the browser build.
- **Relative paths and `~` work.** They resolve on the machine running the
  engine, and a missing output folder is created when the conversion starts.
- **An existing package is never overwritten.** A conversion that would land
  on an existing output name now stops with an error instead of replacing the
  file. Re-running a conversion previously destroyed the package it had
  produced the first time.
- **The work-in-progress warning says what it means**: a package can install
  and still refuse to launch, so keep the source you converted from.

### Install failures say what actually happened

- **Stream install no longer sends you off to upload a multi-GB package when
  the real problem is the loader.** If the installer helper could not be
  delivered because port 9021 was closed, the app offered "Upload & install"
  as a recovery — which cannot reopen the loader and only repeated the same
  failure after a full upload. It now tells you to reload the payload loader
  and retry Stream.
- **`0x80B2116F` is described honestly.** The old text called it a known
  firmware/package incompatibility. The code turns up across several packages
  and several firmwares, and the cause is not established, so the message now
  says that while still pointing at the PS5's own Debug Settings → Package
  Installer route.
- **An update skips a step we already know is rejected.** A staged patch used
  to be sent to the helper first, which tried an in-process install measured as
  failing on both tested consoles (`0x80B2150F` on 5.10, `0x80B2116F` on
  9.60), and only then fell back to the standalone installer. It now goes
  straight to that installer — but *only* when it is already running, so a
  console whose loader is not loaded keeps the previous path rather than
  failing early on hardware where the in-process route does work.

### Payload

- The opt-in installer experiment (`PS5UPLOAD_FULL_ESCALATE`) now escalates
  before AppInst initializes, matching the standalone DPI daemon's order, and
  restores the original credentials and aborts if any step fails. It remains
  off by default.

## 5.28.0

**Screens wait for a console instead of pretending, and every on/off setting
is the same switch.**

### Screens that need a console now say so

- **Install Package no longer draws its whole staging UI with nothing
  connected.** It used to show a small "No PS5 host set" warning and then the
  full screen anyway. It now hands the screen to the same connection gate the
  rest of the app uses, which names the actual problem — the engine is down, no
  console is set up, or the helper isn't running — and offers the one click
  that fixes it. The header stays, so the console chip still tells you what you
  are pointed at.
- **The same fix for Screenshots, Videos, Library, nanoDNS, and Processes,**
  each of which was drawing its own version of "connect first" underneath a
  full set of controls.
- **Convert to FPKG keeps working with no console.** The conversion runs on the
  machine hosting the engine, so only the install step at the end is gated.

### One switch for every setting

- **The checkboxes that turn something on or off are now the switch** used by
  the beta-feature setting. That covers all of Settings, Continue on failure,
  Auto-refresh, Mount read-only, Also patch libc.prx, the bug-report sections,
  and the view filters on Processes, Installed apps and Cheats.
- **Picking things is still a checkbox.** Table rows, file-system entries, the
  payload multi-pick, and the tri-state "select all" keep their checkboxes — a
  switch means "on/off", not "these ones".

### Fixed

- **Stream install refused to run with no console set** instead of failing
  somewhere further in.
- **Dropping a `.pkg` on the window with no console connected no longer starts
  a staging upload.** The drop handler is registered on the window, outside the
  screen, so it needed its own guard.

## 5.27.1

**The Android build compiles again. Nothing else changed.**

The 5.27.0 release went out without its Android app: the build failed while
that release was already being assembled. The cause was an arithmetic error in
the package converter that only exists on 32-bit ARM — the Android build
targets armv7, where a memory offset is 32 bits wide, and one was shifted by
32. Desktop and Docker were never affected, and the bytes written by the
converter are unchanged.

If you installed 5.27.0 on desktop, you already have everything in 5.27.1. The
Android app is the only thing this adds. For what actually changed in the
feature set, read the 5.27.0 entry below.

## 5.27.0

**Installs tell you more and lie less, and a first look at the package converter.**

### Installing packages

- **It tells you when the console already has the package**, before anything is
  transferred. The check is the engine's own — the same one the completion test
  uses — so the badge and the install result cannot disagree.
- **Progress no longer runs past 100%.** The console re-fetches ranges, so the
  old number was a raw byte sum: a 1.35 GB package reported 1.53 GB fetched. It
  now reports the furthest byte reached, and never runs backwards across the
  handover from download to install.
- **A stalled install says it is stalled** instead of looking like a failure,
  and the phase names come from the console.
- **Installing a fake package (FPKG) says what it needs.** The card above the
  button names the three things the console must have loaded first — kstuff,
  `a53_ppr_install_fast.elf` and `shadowmountplus.elf`.

### Web UI

- **Install packages straight from the server's library.** The web UI could
  only stream a package sitting on the machine you had it open on; it can now
  install what the engine itself is holding.

### Connection

- **The helper redeploy loop stops before it hurts.** Every delivered payload
  replaces the helper running at :9021, so a console that had stopped answering
  could be held down by the very loop meant to revive it. It now stops after
  three unanswered deliveries and says so.

### Beta

- **Convert to FPKG** — behind Settings → Beta features — turns a game folder
  or an `.exfat` / `.ffpkg` mount image into an installable package. It is
  **not finished**: it can produce a package the console installs and then will
  not mount. Off by default, and the screen says so.

## 5.26.0

**Your account ID, a readable fan curve, and consoles in the order you want them.**

### Profile

- **Your account ID is visible again.** It always reached the app; the screen
  was throwing it away and showing a dash instead, on every console that has
  an account.
- **Both forms are shown, and both copy.** The same account is written one way
  by the console and another by Remote Play pairing — pasting the wrong one
  into the Remote Play field simply fails. The Remote Play form is now
  labelled as such, so there is nothing to work out.
- **You can change the account ID**, with a warning that spells out what it
  costs: saves made under the old ID stop being recognised until you put it
  back. It asks you to confirm, and shows you the old value first.
- The account section is no longer called "Offline-account slots" unless you
  actually have an offline-activated account — a normal PSN account lives
  there too.

### Console

- **The fan curve editor is readable.** Bigger, responsive, with presets, and
  it tells you the duty cycle at any temperature instead of making you read it
  off a cramped graph.
- **Console health explains itself when it is empty.** It used to show a wall
  of dashes with no hint whether the reading was unsupported, still loading,
  or genuinely broken. It also no longer trusts a boot count the console does
  not reliably report.

### Getting around

- **Order your PS5s.** Drag them into the order you want in Manage PS5s, and
  both the console dropdown and the tabs at the top follow it.
- **About sits at the bottom of the sidebar**, below whatever you have starred,
  instead of pushing your own screens down.
- **Settings line up.** The panels were different sizes and aligned oddly; the
  grid is now even at every window width.
- **Discord is linked from About**, alongside GitHub and X, and the bug-report
  screen points at GitHub issues and the Discord bug channel.
- **Payload suggestions.** If you are not sure what to install, the essentials
  are named: kstuff-lite, shadowmountplus and nanodns.

### Under the hood

- A 64-bit account ID can no longer be quietly rounded in transit — it used to
  be possible to activate a *different* account than the one you typed, failing
  in the worst way by appearing to work.

## 5.25.0

**Fixes the console disconnects and "ps5upload isn't responding".**

### Hardware

- **Reading sensors no longer risks dropping your console connection.**
  ps5upload asked the PS5 for SoC power draw using the wrong call shape, and
  the console wrote far more data back than ps5upload had made room for. On
  consoles that report power draw this corrupted the helper's memory — which
  showed up as the app going unresponsive, or the connection dying moments
  after it was established. It has been reported as a firmware problem for
  months; it was ours.
- **Power draw is now read correctly** — the total across the PS5's eight
  power rails, instead of a mis-read number that had to be guessed at.

If you saw disconnects, this is very likely the cause. Consoles that never
reported power draw were never affected.

## 5.24.0

**Choose whether you get early releases or only verified ones.**

### Updates

- **New setting: "Get pre-release versions"** (Settings → Updates). Off by
  default, and your choice is remembered.
- **Releases are now checked on real hardware before they're offered to you.**
  Every release is published as a pre-release first and promoted by hand once
  it has been verified, so leaving the new setting off means you're only
  offered builds that someone has actually run on a console.
- Turn it on to be offered new releases as soon as they're published.

## 5.23.0

**Waking your PS5 now signs you in on PS5 firmware 9.60.**

### Wake & sign in

- **Wake-from-standby lands on your user, not the user-select screen** — on
  consoles running firmware 9.60, verified repeatedly from a cold rest. It
  takes about 10-15 seconds.
- **Honest errors when it doesn't work.** ps5upload used to blame your RP-Key
  for failures that had nothing to do with it, and in one case reported
  "signed in" for a console still sitting on the user-select screen. It now
  says what actually happened.

### Known limitation

- **Firmware 5.10 consoles still stop at user-select after a wake.** Signing
  in works normally on those consoles once they're already awake. This needs a
  further piece of Sony's Remote Play protocol that ps5upload doesn't yet
  implement — tracked in issue #318.

## 5.22.0

**Wake and sign-in set themselves up, and installs stop reporting success as
failure.**

### Wake & sign in

- **One button now sets up wake-from-standby.** ps5upload reads what it needs
  from the console itself — you no longer have to hunt down a wake code, a
  registration key and an RP-Key, and you no longer need Chiaki or any other app
  to get them. Typing them by hand is still there as a fallback, tucked away.
- **Remote Play is switched on for you** as part of that setup, instead of the
  attempt failing with "Remote Play is turned off on the console".
- **Setting up used to silently save nothing.** The keys the console returns
  were a different length than the app expected, so a setup that looked
  successful left sign-in unconfigured. Fixed.
- **The panel says what's happening** — whether it's ready, part-way (wake works
  but stops at user-select), busy, or waiting for you to turn the console on.

### Installs

- **Successful installs are no longer reported as failures.** The install helper
  on the console was crashing right after it queued the work, so the app never
  heard back and said the install had failed — while the game or patch was
  installing normally. Packages that looked broken were fine all along.
- **Package installs show up in Tasks** with progress, like uploads do, instead
  of leaving you guessing whether anything was happening.
- **Better advice when a patch really is refused.** The old message pointed at
  the console's own Package Installer, which is the same path ps5upload already
  uses, so it could not have helped.

### Fixes

- The app no longer risks a blank screen on older Android WebViews.

## 5.21.0

**Cheats show up for every game, patch installs are honest, and interrupted work
recovers on its own.**

### Cheats

- **Downloaded cheats now appear for every game.** Some cheat files are saved in
  UTF-16, which the on-console reader couldn't see — so those games showed "No
  cheats found" even though the file was there. They're now read correctly.
- **Cheat versions are shown in the list**, so it's easy to pick a cheat that
  matches your installed game build.

### Installs

- **Patch failures explain themselves.** When a patch or DLC can't install, you
  get the real reason — base game missing, wrong version, content-id mismatch,
  not enough space, console busy — instead of a silent stall or a false success.
- **Patch and DLC installs check for the base game first.** Installing an update
  or add-on whose base game isn't on the console used to accept the job and
  stall for ten minutes before failing. Now it's rejected instantly with a clear
  "install the base game first."
- **The update installer is kept ready.** The install daemon is re-armed
  automatically after a standby, and if it dies while the console stays awake —
  so applying an update no longer fails by discovering, minutes in, that the
  installer was never there.

### Reliability

- **Interrupted uploads resume on wake.** If the console rests part-way through
  an upload, the transfer used to give up and wait for you to click Retry. Now,
  once the console wakes and the helper is back, the upload picks up where it
  left off on its own — only for connection-class interruptions, never for a
  real failure like out-of-space.
- **Cleaner wake sign-in teardown**, closing the Remote Play control session
  gracefully after signing your user in.

## 5.20.0

**Wake your PS5 from standby — and wake it straight into your user.**

### Power

- **Wake from standby over the network.** When the console is asleep, a Wake
  button brings it back on, using Sony's discovery protocol (a PS5 does not
  answer Wake-on-LAN). The setup panel spells out the three console settings
  wake needs — Remote Play, plus *Stay Connected to the Internet* and *Enable
  Turning On PS5 from Network* — because without any one of them the wake
  fails silently.

- **Wake & sign in.** A plain wake stops at the user-select screen. Give the
  console its Remote Play session keys and the wake also signs your user in,
  bringing the console up on the home screen the way the official Remote Play
  app does. If the account has a login passcode, the app says so rather than
  hanging.

## 5.19.0

**Cheats tell you what they are and when they fire, and the power controls are
on the home screen.**

### Cheats

- **Downloaded cheats show the game's name**, with the title ID underneath —
  including games you do not have installed, which is exactly when a bare ID is
  least helpful.

- **The console tells you when a cheat takes.** Turn one on while you are
  playing and a notification appears on the PS5 naming the cheat. You also get
  one when a game starts with cheats already enabled.

- **Filter the collection** by cheat format, by the game version a cheat was
  written for, and by "only my games" — which turns thousands of entries into
  your shelf.

### Power

- **Power controls are on the home dashboard**, not just at the bottom of
  Manage connections.

- **Wake a sleeping console.** If ps5upload has seen your PS5 before, it can
  wake it from rest mode. This needs "Enable Turning On PS5 from Network"
  switched on in the console's power settings — the app tells you so if nothing
  happens.

Thanks to @realgooseman for both suggestions.

---

## 5.18.2

- **Backport is no longer greyed out for the wrong reason.** A library-overlay
  problem reported while one game was starting could disable backporting for a
  completely different game, and a brief hiccup during a normal launch could
  disable it for that game too. A problem now only counts against the game it
  actually concerns.

- Housekeeping: removed some stray development screenshots that had been
  committed by accident, and tightened the ignore rules so the next ones cannot
  follow them in.

---

## 5.18.1

**The new backport-pack screens now speak every language ps5upload supports.**

- The 22 strings added for installing a backport pack — and for the clearer
  overlay and scan messages — shipped in English for everyone. They are now
  translated into all 18 languages, placeholders and all, and checked by the
  coverage gate rather than excused from it.

- Translated by hand, because several of them are instructions. "Restart the
  console, because closing the payload that made the mount does not remove it"
  is not a sentence worth guessing at.

---

## 5.18.0

**ps5upload can install a whole downloaded backport pack, and the library
corpus stops learning things that were never true.**

### Install a backport pack, not just a third of one

Backports circulate as a folder — `fakelib/` plus an `eboot.bin` that is
already patched, replacement `sce_module/` files, and the game's own engine
plugins. Until now ps5upload could only ever apply the `fakelib/` part, so a
pack that fixed a game anywhere else could not be used here at all.

- **Point it at the folder and it installs the lot.** Everything it replaces is
  backed up first, so Undo puts the game back exactly as it was. The eboot is
  written last: if anything goes wrong before that, the game still starts
  exactly as it did.

- **No SDK patch is applied.** A pack's eboot arrives already downgraded, and
  patching it again would rewrite a correct field and break the signature it
  shipped with.

- **Only the libraries are kept for later.** They are the reusable part and go
  into the corpus for every future backport; the eboot and modules belong to
  one game and are installed straight from the folder rather than stored.

- **It warns before it runs out of room.** The backup is a copy, so replacing a
  256 MB eboot briefly needs space for two.

- **Pointing the old import at a pack used to make a mess.** Every pack carries
  `.prx` files outside `fakelib/`, and all of them were swept into one library
  set — a combination no game has ever run. Files are now recognised by where
  they sit in the pack, not by their extension.

### The corpus stops collecting things that are not backports

- **A `fakelib/` folder is no longer taken as proof.** A game that was dumped
  but never downgraded can still have one, and its leftover files were being
  recorded as a library set — which the app then offered FIRST for that very
  game, where it could never work. Those titles are now skipped and counted, so
  a scan that finds nothing says why instead of looking broken.

- **Sets are offered based on what actually ran.** A set your other console is
  recorded running for a game is now preferred for that game, even when the set
  was originally harvested from something else entirely.

- **One console stops counting as two.** Sightings were told apart by the name
  you gave a console, so renaming it — or the app using its address once and its
  name the next time — made a single machine look like corroborating evidence
  from two.

### Backporting explains itself better

- **"An external BackPork is active" was often us.** A game starts more than
  once as it launches, and the second pass was seeing the overlay the first pass
  had just created. It now recognises its own work, and tells apart "BackPork is
  running, stop it" from "something left a mount behind, restart the console" —
  which need opposite fixes.

- **A blocked launch no longer sticks.** The warning used to stay up until the
  payload was reloaded, long after the cause was gone.

---

## 5.17.10

**Backporting can now find a working library set on its own, and scanning a
second console finally counts for something.**

### Let it try the sets for you

Finding the right library set was always a loop: install, launch, watch, undo,
pick the next one, repeat. Nothing about that needed a human.

- **"Try sets automatically" does the whole loop.** It installs a set, launches
  the game, watches it, and if it does not start it undoes the change and moves
  to the next candidate — stopping as soon as one runs, and leaving that set
  installed. There is a Stop button; it finishes the set it is on rather than
  abandoning a half-installed title, so the game is never left in pieces.

- **It stops when trying more cannot help.** If the title's eboot turns out not
  to be backported at all, no library set can fix it, so it says so once instead
  of working through every set to reach the same answer a dozen times. And a
  failure that asked for MORE libraries only tries larger sets afterwards.

- **Every launch is still judged the careful way.** Launching fails on its own
  roughly one time in three, so a set is only rejected after repeated attempts
  agree — auto mode uses the same evidence rules as doing it by hand.

### Scanning a second console now makes the next backport smarter

- **Sets remember which game and console they came from.** The same backported
  game on two consoles stores as one set — and the second console's copy used to
  be thrown away as a duplicate, taking the evidence with it. Both are now
  recorded.

- **Sets that more than one console runs are offered first.** A combination two
  separate machines actually run is a better first guess than one seen once.
  Your own game's set still comes first when the corpus has it. Re-scanning the
  same console does not make a set look better attested than it is.

- **Nothing you already collected is lost.** Existing corpora keep working and
  are counted as one sighting rather than none, so sets you gathered before this
  release do not sink below newly scanned ones.

---

## 5.17.9

**Backporting works again: the library scan finds your games, it now collects
from every console you own, and the Backport button is no longer stuck behind a
warning that was not true.**

### The scan finds your backported games again

Scanning a console for backport libraries reported "No backported games found"
even on a console full of them, which left you with an empty library corpus and
no way to back anything port.

- **The scan was talking to the wrong port.** It asked the console for each
  game's `fakelib/` folder on the transfer port instead of the management port,
  so every single lookup failed. Measured on a 9.60 console: all 40 titles came
  back as "not backported" before, 34 library sets after.

- **A failed scan no longer looks like an empty console.** Any error reading a
  game — console asleep, unreachable, permissions — was reported identically to
  "this game was never backported", and the summary said zero errors. It now
  tells those apart and says which console it could not reach.

### One library corpus, fed by every console

- **Scan collects from all your consoles at once.** The button used to read
  only the console you had selected. It now sweeps every console you have set
  up, skips any that are asleep (naming them), and files everything into the
  one shared library corpus. Libraries harvested from one console are usable
  when backporting on any other.

### The Backport button is no longer falsely blocked

- **"Library overlay is not available — send the current ps5upload payload"
  was wrong.** The payload was reporting its overlay status correctly all
  along; the engine was silently dropping that status before it reached the
  screen, so the button stayed disabled no matter how current your payload was.
  Backport is available again on a console running a current payload.

### Smaller things

- The backport summary showed a literal `{profile}` instead of the set name.
- Backport wording now says "set" throughout, matching what the corpus actually
  stores, instead of the older "profile".

---

## 5.17.8

**Backport a game from inside ps5upload — including disk-image titles — plus a
fix for update failures that blamed the wrong thing.**

### Backporting, without the four-tool ritual

Games built for firmware newer than your console need their SDK version
lowered and replacement system libraries added. That used to mean a separate
SDK changer, a separate BackPork, and a folder of libraries you had to source
yourself. It is now one button in Games, and the pieces it needs are managed
for you.

- **The libraries come from your own games.** They are Sony files, so
  ps5upload cannot ship them. The first time you back port something, it offers
  two ways to get them: import a pack you already have, or scan your console
  and collect them from games that are already backported. Either way they are
  kept once and reused for every later backport, and you can add more at any
  time from Settings → Backport libraries.

- **A library set is installed whole.** Sets are never mixed. Testing on
  hardware showed a game that runs fine on its own nine libraries fail to start
  at all on a different game's six — so ps5upload offers you sets that a real
  game actually shipped, rather than assembling one from parts that have never
  run together.

- **Disk-image games work too.** Titles that live in a `.exfat`/`.ffpkg` image
  managed by ShadowMount+ used to be out of reach because the image is mounted
  read-only. ps5upload now asks ShadowMount+ to remount just that one image
  writable for the duration, patches it, and puts it back — no payload restart,
  no moving your game file anywhere.

- **It tells you what happened, and does not pretend to know more than it
  does.** After installing a set it launches the title and watches. A failed
  launch is retried, because launching is unreliable enough on its own that one
  failure proves nothing. If the game is still running afterwards it asks *you*
  to confirm it reaches gameplay rather than declaring success — and if the
  title was never patched in the first place, it says so instead of blaming the
  libraries. Undo puts the game back exactly as it was.

### Update installs

- **Failures now name the reason the console actually gave.** When the PS5
  declines an update, ps5upload retries through a small installer it sends to
  the console. If that installer could not be delivered, you used to be told
  only about the delivery problem — the code the console rejected it with, and
  the remedy that goes with it, were dropped. Both halves are now reported.

- **No more "re-run your loader" when your loader is running.** That advice was
  shown whenever port 9021 refused a connection, including to people whose
  loader process was plainly alive — it had simply stopped listening. When a
  loader is visible, ps5upload now says so, and suggests loading it again
  rather than starting it.

  If your PS5 refuses an update this way, the route that works is on the
  console itself: Settings → System → Debug Settings → Game → Package
  Installer. Your upload is not wasted — the package is already on the PS5.

---

## 5.17.7

**One report, four fixes: updates that couldn't reach the console, an error
that blamed the wrong thing, and a 6 GB re-upload nobody asked for.**

- **A failed install no longer restarts the upload on its own.** When an update
  failed to install, the app treated it like a dropped connection and re-ran the
  whole queue item — which for a package means uploading it again from scratch.
  One user watched a 5.93 GiB update start over six seconds after the error,
  with no prompt. The bytes were already on the console; re-sending them could
  never have changed the outcome. Anything that fails *after* the upload has
  committed — the install, or a mount — is now final, and the package stays on
  the PS5 for a retry.

- **The update installer is now started early, while the console is known to be
  reachable.** ps5upload applies updates through a small installer it hands to
  the console's own payload loader. That loader belongs to your jailbreak, not
  to us, and it can stop answering partway through a session — which is exactly
  what happened to the person who reported this: it accepted ps5upload's helper
  and then refused everything four minutes later, so the installer could never
  be delivered and the update failed. ps5upload now starts that installer as
  soon as it has talked to the console, rather than an hour later when an
  upload has already finished. Once started it stays running, so the loader is
  never needed again.

  Verified on two consoles: the installer comes up in about half a second,
  leaves the helper running beside it, and a later install uses it without
  touching the loader at all.

- **The self-hosted web UI can now redeploy the helper.** Its check for "is the
  console running the right helper" asked the desktop shell for the app
  version — a call that does not exist in a browser and threw, so the whole
  check quietly did nothing there. That is also why the web UI could never
  restore a helper it had just found stale or offline.

- **"ps5upload couldn't start the PS5's update installer" told most people the
  wrong thing.** That message blamed a self-hosted engine built without the PS5
  payload SDK. That is one of three unrelated causes, and it was the *least*
  likely: the common one is that the console's own ELF loader has stopped
  answering on port 9021, so the installer can't be delivered at all. The
  message now names which of the three actually happened, and what to do about
  it — and all three now say the package is already on the PS5, so nothing needs
  uploading again. In every language the app speaks.

- **The web UI stopped logging a warning on every upload.** It asked the
  desktop shell to keep the machine awake — a call that doesn't exist in a
  browser. Nothing was broken, but each attempt left a scary-looking failure in
  the log and in any bug report captured during a transfer.

- **Bug reports now record which PS5 ports were answering.** The loader port is
  the one dependency the whole update-install fallback rests on, and it isn't
  ours. A report where it was down took a log grep to spot; now it's in the
  snapshot alongside free space and the installed titles.

---

## 5.17.6

**A build fix, and one that quietly protected the Docker image.**

- **Building the app no longer damages its own dependency lockfile.** Every
  build ran `npm install`, which on npm 10 deletes information newer npm
  versions record — including which native components match Alpine/musl, the
  base the web UI Docker image is built on. It had to be undone by hand before
  every release, and had it ever been committed, that image could have been
  built with the wrong native binaries. Builds now install strictly from the
  lockfile (`npm ci`, the same thing CI does) and leave it alone, and a new
  check fails the build if the file ever loses that information again.

---

## 5.17.5

**An update that silently does nothing is now reported as a failure, and tells you how to fix it.**

- **The PS5 could accept an update and then discard it.** The console returned
  success, ps5upload believed it, and the game stayed on its old version with
  nothing to explain why. That is the "base game installs but the update fails"
  problem people have been reporting. ps5upload now checks the game's version
  after an update and, if it did not move, says so instead of claiming success.

- **And it tells you the fix.** It happens when the console cannot match the
  update to the base game you have installed: it reports success and copies
  nothing. Installing the matching base package through ps5upload (choose
  Override) and then applying the update makes it work. That is now the message
  you get, in every language the app speaks.

  Verified on a console: the same update did nothing at all over the base game
  that was already there, and applied in about two and a half minutes after the
  base was re-installed from its matching package — same console, same
  firmware, same storage.

- **You are warned before it can happen.** When you install an update for a game
  whose base package did not come from ps5upload, you now get a heads-up first,
  with the fix, instead of finding out afterwards. It is a warning, not a block:
  it means the update may not apply, not that it will fail.

- **A re-installed update is not mistaken for a failure.** The console removes
  the old update before putting the new one in place, so for a minute or two a
  game legitimately looks like it has gone backwards. ps5upload waits that out
  rather than reporting a problem that is not there.

- Verified end to end on two consoles from a clean slate — base game, update
  and three DLC, on both an older and a newer firmware, installing to internal
  storage and to an M.2.

---

## 5.17.4

**You can file a bug report from the self-hosted web UI.**

- **The web UI could not produce a bug report at all.** It showed the whole
  form — description, options, screenshot list — and then, where the button
  should have been, a line of grey text saying a bug report needed the desktop
  app. So you filled everything in and only then found out you could not send
  it. One reporter put it plainly: "Could not capture a bug report on the
  webui." The button is now there and it works: the engine builds the zip and
  your browser downloads it.

- **Screenshots can be attached in the browser too**, using the normal file
  picker.

- **The bundle tells you what it is.** A report built in a browser cannot
  contain quite the same things as one built by the desktop app, so the README
  inside the zip now says which parts differ and where to get the rest — for a
  Docker setup, the engine's full log is `docker logs` on the container.
  Nobody should have to guess whether a missing file is a clue.

---

## 5.17.3

**A repeat upload no longer deletes the file it already delivered — and failure messages now speak your language.**

- **Re-uploading something that had already finished could destroy it.** When a
  transfer was retried after it had actually completed — the Retry button, or a
  retry the app made on its own — the console deleted the finished file and then
  reported `direct_rename_failed`. Every further retry repeated the deletion, so
  the file you had successfully uploaded simply vanished and the queue sat at
  0 B. Committing the same transfer twice is now harmless: if the file is
  already in place at the right size, that is treated as success and nothing is
  touched. Nothing deletes a destination any more until there is a verified
  replacement ready to take its place.

  This was reproduced on a real console before and after the fix — old build:
  file gone; fixed build: file intact.

- **Transfer and install failure messages are translated.** These messages —
  out of space, drive disconnected, path refused, transfer interrupted — were
  English-only in every language, which is the worst moment to be handed a
  language you may not read. All of them are now available in the app's 19
  languages.

- **Clearer wording when there is genuinely nothing to publish.** The old
  message blamed a rename and printed an empty path. It now says what actually
  happened and what to do: upload again and choose Override rather than Resume.

---

## 5.17.2

**Logs say what they mean, and a bug report now carries what we actually need.**

- **The engine log no longer labels everything an error.** The engine writes
  all of its output — routine, warning, failure alike — down one pipe, and the
  app was stamping that whole pipe as an error. A perfectly healthy session read
  as a wall of `[engine:err] ... 200 (0ms)` lines, every one of which was a
  success. Lines that already state their own level are now left alone. The Logs
  screen in the app was always right about this; it was the log file inside a bug
  report — the one a maintainer reads — that was wrong.

- **The log stopped filling up with itself.** The Logs screen asks the engine for
  new lines about once a second, and each of those requests was being written to
  the log. Watching the log made it grow, forever, burying real activity. Reading
  the log is no longer an event.

- **Failures are recorded as failures.** Nothing in the engine had ever been
  logged at error level, so every bug report said "0 errors" no matter what had
  gone wrong, and filtering for errors showed an empty list. A transfer that dies
  and an install the console refuses are now errors. Advisories that cost you
  nothing stay warnings.

- **Bug reports capture more of what a report is usually about.** Newly included:
  free space per drive *with the reserved amount* (a 5.17.0 report about missing
  space needed a hand-grep through helper logs to explain — that is now visible
  at a glance), the list of installed titles, why each transfer ended rather than
  just that it did, and what the console reported about an install. Package
  filenames are included; the folders they came from are not.

---

## 5.17.1

**Uploads to internal storage are no longer refused when there is plenty of room.**

- **The "not enough space" rejection was wrong.** 5.17.0 added a capacity check
  that held back a flat 80 GB on the PS5's internal storage before deciding
  whether an upload would fit. That figure came from one console where the PS5
  really did stop accepting writes with ~86 GB still showing free, and it does
  not carry over to other consoles: the gap it was modelling turned out to be
  anywhere from nothing at all to about 58 GB. The result was a check that
  refused transfers with obvious room for them — a 2.5 GB update onto a console
  reporting 86 GB free, a 70 GB game onto one reporting 136 GB. If your Volumes
  screen showed a large "reserved for system" figure and almost nothing
  available, that was this.

  The check now holds back only a small filesystem working margin, so it stops
  a transfer only when the space genuinely is not there. A console that
  overstates its own free space is still caught — but while writing, where
  ps5upload already turns it into a plain explanation of what happened instead
  of a bare connection error, rather than up front on a guess.

  If you update the app but keep an older helper on the console, you are not
  stuck: the app now ignores the old 80 GB figure when the helper reports it.

---

## 5.17.0

**The self-hosted web UI catches up with the desktop app.**

- **Most of the app now works from the self-hosted web UI.** The browser build
  translates each of the desktop app's actions into an engine request, and that
  translation table had fallen a long way behind: Cheats, the SMB browser,
  Backup, SDK Changer, Game Activity, Notifications, the FTP server, Fan Curve,
  FW Spoof, drive sensors, avatar apply, TMDB lookups, package and archive
  inspection (zip / 7z / rar / ffpkg / bps), user create and delete, and every
  transfer and download action were all missing from it. The engine had been
  serving every one of those routes the whole time, so the screens rendered
  normally in a browser and then failed the moment you pressed a button. All of
  them now go through. A build-time check keeps the two sides in step, so a
  newly added action can no longer go missing here unnoticed.

- **Connection status works in the browser.** Steps 1 and 2 of the Connect
  screen could not tell whether your PS5 was reachable, because probing a TCP
  port is something a browser cannot do. The engine now probes on its behalf —
  and it is the better vantage point anyway, since it sits on the same network
  as the console.

- **No more "Save failed" alert on a successful install.** Every change to the
  upload queue tried to write the desktop app's queue file, which does not
  exist in a browser. The Upload screen reported that as "Queue changes could
  not be saved — free disk space or fix permissions" over installs that had in
  fact succeeded. The queue is now kept in the browser itself, and survives a
  reload.

- **Docker images built from source carry the on-console installer.** The two
  helper images the engine embeds were never copied into the build context, so
  anyone building their own image got one that installed base games but turned
  every update away — the same failure this release fixes everywhere else. Only
  the official images were unaffected.

- **Screens that cannot work in a browser are no longer offered there.** The
  first-run wizard and the SMB "download to this computer" button both need the
  desktop app; they now stay hidden instead of failing when used.

---

## 5.16.0

**Game updates and DLC install from the self-hosted web UI.**

- **Updates and add-ons now install from the browser, not just base games.**
  An update can't go through the PS5's in-app installer — on firmware 10 and
  newer it turns patches away, and the one remaining in-app route is the
  destructive one that can wipe the base game, so ps5upload refuses it. The
  install that actually works hands the package to a separate on-console
  installer daemon, which means sending that daemon to the console and putting
  the ps5upload helper back afterwards. The desktop app does that from its own
  bundled copies. A browser tab can't: it has no way to open a socket to the
  console, and no copy of the files. So every update installed from the web UI
  stopped with "this update couldn't be applied", while base games — which
  never need that route — installed fine. The engine now carries both helper
  images and does this itself, so the browser and the desktop app take the same
  install path. This also unblocks Stream (beta) installs in the browser.

  The released engine binaries and the official Docker images
  (`ghcr.io/phantomptr/ps5upload-engine`, `…-engine-webui`) include the images.
  If you build the engine from source without the PS5 payload SDK it has none,
  and it now says so plainly instead of reporting the console as having
  declined the update; you can point it at your own copies with
  `PS5UPLOAD_PAYLOAD_DIR`.

- **A clearer message when the update never reached the console.** "The PS5
  declined it — most often because the update doesn't match your installed
  version" was shown even when the request never got that far, which sent
  people hunting for the wrong version of a game. Failing to start the
  installer now says exactly that, and what to do about it.

---

## 5.15.0

**Reliable browser uploads, safer firmware-12 helper recovery, and an opt-in 7z decoder speed-up.**

- **Folder uploads now start from the self-hosted UI over plain HTTP.** The
  browser build used a secure-context-only UUID API before it contacted the
  engine. Browsers hide that API on LAN addresses such as
  `http://192.168.x.x:19113`, leaving the task at “Starting…” forever. Upload,
  queue, and payload-playlist IDs now use the browser's LAN-safe cryptographic
  random source, with a compatibility fallback for older webviews. Once the
  engine accepts an upload, it continues independently if that browser tab is
  closed.

- **The helper's rest-mode recovery is fail-closed on newer firmware.** A
  network or manual clock correction can no longer be mistaken for a wake and
  trigger raw credential writes. Recovery now requires matching realtime and
  monotonic gaps plus a successful proof that no game is running. Unknown
  process layouts are rejected, failed elevation stops the sequence, and the
  detached watchdog no longer calls the mount scan that can hang on some
  firmware/loader combinations.

- **7z/LZMA2 uploads can opt into multiple decoder threads.** The engine
  updates to `sevenz-rust2` 0.22.2 and `lzma-rust2` 0.20.1, and adds
  `PS5UPLOAD_7Z_THREADS` (1–16). It stays on one decoder thread by default,
  because multi-threaded LZMA2 decode is not free: the decoder splits work on
  dictionary-reset chunks and buffers each unit's decompressed output in
  memory. On a 2.5 GB test archive, peak RAM went from 74 MiB to 2.3 GiB for
  an archive packed with 7-Zip's own multithreading (about 24% faster), and to
  4.4 GiB with **no** speed-up at all for a solid archive — the RAM cost
  scales with the archive, not with the thread count, so a large game dump
  could exhaust memory. Turn it on if you are CPU-bound on a multi-threaded
  archive and have RAM to spare. File and shard order is unchanged either way,
  preserving byte correctness and resume safety.

---

## 5.14.0

**Search your games, and a steadier Tasks list.**

- **Search the "Ready to play" tab by name or game code.** A search box at the
  top of Games → Ready to play filters as you type, matching the game's name,
  its CUSA/PPSA code, and the path it was registered from. It searches every
  section at once — installed, disk images, folder homebrew, system — so you
  don't need to know which one a title lives in, and sections with no matches
  get out of the way. Game codes match however you type them: `CUSA00900`,
  `cusa-00900` and `ppsa 01342` all find the right game, because codes get
  copied out of filenames and forum posts with punctuation attached. Escape
  clears the box. The "Game files" tab already had its own search; this closes
  the gap on the other tab.

### Fixes

- **The Tasks list no longer shuffles while transfers run.** With two uploads
  going, the rows were ordered by "most recently updated" — and since every
  progress tick updates a task, the two rows swapped places about twice a
  second, so the progress bars appeared to flicker between them. Active tasks
  are now ordered by when they started, which doesn't change while they run:
  new tasks appear below, and nothing already on screen moves. Thanks to the
  reporter.

---

## 5.13.1

**Fixes the Fan threshold card appearing over and over on the Console tab.**

- **The Console tab no longer fills up with copies of the Fan threshold
  card.** Introduced in 5.13.0: the card kept its own copy of the console's
  address as its identity, and the new System time card was given the same
  one — so the app could no longer tell the two apart and added a fresh copy
  of the card on every five-second sensor refresh. The longer the tab stayed
  open, the more copies appeared. Both cards now have distinct identities,
  and a test fails the build if any two cards on a screen are ever given the
  same one again. Thanks to the reporter who spotted it the day 5.13.0 went
  out.

- **The Linux white-screen fix now adapts to your graphics setup.** The app
  detects what it is running on and applies only the workarounds that stack
  needs: every Linux session gets the DMABUF renderer disabled, and NVIDIA on
  Wayland additionally gets accelerated compositing disabled and — when
  launched through `PS5Upload.sh` — your system's `libwayland-client`
  preloaded. Previously only the first of those was applied, so NVIDIA
  Wayland users still got a white window and had to find the other two
  themselves. The extra switches stay off everywhere else on purpose: they
  cost scrolling smoothness, which this app's long lists feel. If detection
  misses your setup, `PS5UPLOAD_FORCE_WAYLAND_PRELOAD=1` forces it, and
  setting any of the variables yourself still overrides the app. Thanks to
  the reporter of issue #285. See the FAQ entry "white/blank screen" for the
  full table.

- **Don't launch the Linux build with `sudo`** — it is never needed, and it
  leaves root-owned files in `~/.ps5upload` that make later normal launches
  fail in confusing ways. The FAQ now says so, with the one-line fix if you
  have already done it.

---

## 5.13.0

**Sets your PS5's clock from internet time.**

- **Sync the console clock to internet time.** Hardware → System time now
  shows the PS5's clock next to your PC's, the drift between them, and a
  button that corrects it from an internet time server (NTP). Both consoles
  this was tested on had drifted on their own — one by three minutes — which
  matters more than it sounds: a clock that is far out breaks PSN sign-in and
  can make games fail their licence checks. There is a second button to sync
  to your PC's clock instead, for a console on a network that cannot reach an
  internet time server.

- **The clock now works on firmware where Sony's own API is missing.** On both
  9.60 and 5.10 the system call for reading and setting the date is not
  exported at all, so the console could not even report its own time — the
  panel just showed a dash. It now falls back to the system clock directly,
  which is what actually sets the time on those firmwares. When that path is
  used the app says so, because Sony's own Settings screen may keep showing
  the old time until you reopen it.

- **The time reply is now checked before it is trusted.** Internet time
  arrives over a protocol with no authentication, and whatever it says would
  become your console's clock. Replies that do not answer the request we
  actually sent, come from a server admitting its own clock is unset, are a
  rate-limit rejection, or claim an implausible date are now refused rather
  than written to the console.

- **Restores the System time panel**, which was removed in 2.23.5 while it was
  experimental. The timezone and DST editor stays out for now.

### Fixes

- **The PS5 payload builds again.** A toolchain update started rejecting four
  leftover variables that were set but never read; they have been removed.
  This blocked building the payload at all, not just this feature.

---

## 5.12.1

**Fixes picking an avatar image on Android.**

- **Choosing a profile picture works on Android again.** The avatar picker
  used the system file chooser, which hands back a reference the app cannot
  actually read — so the image never appeared and you got a "read image"
  error instead. It now uses the same in-app file browser every other picker
  in the app already used, which is why uploads worked while this did not.
  Thanks to the reporter on issue #278.

---

## 5.12.0

**Android layout fixes, a "now playing" cue, and covers that stop reloading.**

- **The Play / Close game button is no longer sliced in half.** On a narrow
  screen the button was not allowed to shrink below its own label, so a long
  one ("Close game", "Needs ShadowMount+") overflowed its card and the card
  cut it off mid-letter. The main action now gets a full-width line of its
  own, and no button anywhere in the app can be clipped like that again.
- **The notifications panel opens on-screen on Android.** It was anchored for
  the desktop sidebar, where the bell sits on the left. On the phone the bell
  is on the right, so the panel grew straight off the edge of the display.
- **Starring a screen now does something on Android.** Favourites only ever
  fed the desktop sidebar, so the star in More changed nothing on a phone.
  Starred screens now appear pinned at the top of More.
- **A running game is easy to find.** It moves to the top of Games with a
  "Now playing" strip — cover, name, play time and Close game — and the Games
  tab shows a dot while something is running, from any screen.
- **Covers appear instantly when you return to a screen.** They were cached
  since 5.11.0, but nothing looked in the cache until two loads had failed
  and a retry timer had elapsed — so every visit still showed grey boxes for
  a second or two. The app now uses artwork it already holds straight away,
  and once it learns your window blocks direct image loading it stops
  re-testing that for every single cover.
- Play time is now counted whenever the app is open, not only while the
  Library screen is showing.

---

## 5.11.0

**Game covers load instantly instead of being fetched over and over.**

- **Covers are now kept on your computer.** Every time you opened a screen
  with artwork, every cover was read from the PS5 again — about 290 KB per
  game, so roughly 6.5 MB for a 23-game library, every single visit. They
  are stored locally now and reused. A repeat view is around 2.5x faster,
  and re-checking a cover that has not changed transfers nothing at all.
- **Games with no cover stop costing anything.** The app remembers that a
  title has no artwork instead of asking the console again on every screen.
- **Nothing is kept forever.** Covers refresh on their own after a day, and
  a console's artwork is cleared the moment you install or uninstall a game
  on it, so you never see a cover for something that is no longer there.
- **Settings → Cached artwork** shows how much space it is using, with a
  button to clear it. "Reset PS5Upload" already removed it too.
- Covers cached for one PS5 are never shown for another.

---

## 5.10.1

**Game covers, actually fixed this time.**

- **Covers now load even when the app's window refuses to fetch them.**
  Cover art was the one thing the app loaded directly over the network
  instead of through its own backend — and on some systems the app window
  quietly blocks that, so every cover fell back to a controller icon while
  the backend reported success. Covers now come through the same channel as
  everything else if the direct load is refused. Verified by blocking every
  direct image load and confirming all artwork still appears.
- 5.10.0 fixed a different cover bug (the scrolling change from 5.9.2). That
  fix was real but was not this one.

---

## 5.10.0

**Game covers are back, and the helper reads the PS5's own databases properly.**

- **Game covers work again.** 5.9.2's scrolling change stopped covers from
  loading in the Library and the Installed games grid. That change has been
  taken off both screens — it can't be combined with artwork that loads as
  you scroll. The file browser keeps it, which is where it mattered most.
- **A cover that fails once now tries again.** Every cover in the app gave
  up permanently on its first failed load, so a moment's hiccup — the app
  still starting, the console busy with something else — left a blank tile
  until you navigated away and back. They retry a couple of times before
  falling back to the controller icon. This is why covers kept breaking:
  three screens each had their own copy of the same give-up-forever logic.
- **Game lists come from the real database instead of a guess.** Reading
  the console's app list meant scanning the raw file for anything that
  looked like text, which sometimes returned a game's name glued to the
  file path next to it. The helper now reads the database properly, so
  names come back as names. The old scanner still covers the case where
  the PS5 has the file locked.
- **New: Console Play Time.** Game Activity can now show the playtime the
  PS5 itself recorded, alongside the time this app has measured. It used
  to report that the console couldn't provide it.
- **New: per-game storage details.** The database behind Settings →
  Storage can be read for any installed game, and a single entry repaired
  when it goes wrong. That repair is guarded: the game has to be closed,
  the entry has to already exist, and both databases are backed up first —
  if the backup fails, the edit doesn't happen at all.

---

## 5.9.2

**Installing is safer, and Stream install is no longer beta.**

- **A failed "Upload & install" could delete the game it was replacing.**
  The PS5 clears the old copy before writing the new one, so an install
  that failed part-way left you with neither. Re-installing a game that
  is already installed from PS5 storage is now refused, with a pointer to
  Stream install instead.
- **Stream install has left beta.** Across both test consoles and
  packages up to 3.5 GB it worked every time, while the staged upload
  path failed every time. It no longer hides behind a warning — and the
  old warning's advice ("if it fails, use Upload & install") pointed at
  the one path that can lose a game.
- **Failed installs say so immediately.** A rejected install used to sit
  on a spinner for ten minutes before admitting it. Installing an update
  whose base game is missing now tells you at once, and errors the PS5
  reports come with the fix rather than just a number.
- **Installs tell you they finished — on the PS5 itself.** A notification
  appears on the console when an install completes, stalls or fails, and
  Stream install now shows its result in the Install Package view instead
  of only in the app's notification bell.
- **Smoother scrolling in long lists.** Game and file lists skip the work
  of drawing rows that are off-screen.
- Bug reports now include the console's own logs on the web build, where
  they were silently empty, plus ShadowMount+'s log, a helper-version
  mismatch flag and the console clock.

---

## 5.9.1

- **"Bring to front" is gone.** Raising an already-running game had to go
  through the PS5's launcher, and every route to it either did nothing or
  destabilised the console UI — which then took the screen back, doing
  the opposite of what the button promised. Press the PS button on your
  controller instead; it always works.

---

## 5.9.0

**Games started from the app stay on screen.**

- **A game would appear, run for about twenty seconds, then drop back to
  the dashboard.** The app misread the PS5's "launched successfully"
  reply as a failure and quietly launched the game a second time, and
  that second launch was what knocked the console UI over. Fixed, and a
  game now holds the screen.
- **A stale helper is now visible.** When the helper running on the PS5
  is older than the app, a banner says so — the most common reason a
  fix appears not to work is that the console is still running the old
  one.
- Covers show for disk images in Games and Game files.

---

## 5.8.0

**Scrolling on Linux is smooth again, and a game that starts behind the
dashboard can be brought forward.**

- **Linux scrolling was sluggish because the app turned off graphics
  acceleration for everyone.** Both WebKitGTK rendering workarounds were
  applied by default to rescue a blank window on some GPU setups — but
  one of them, disabling accelerated compositing, makes the whole page
  render in software. That is barely noticeable on a static window and
  very noticeable on this app's long lists. Only the targeted workaround
  is on by default now; the heavier one is still available if you need
  it (`WEBKIT_DISABLE_COMPOSITING_MODE=1 ./PS5Upload.sh`), and the FAQ
  says what it costs.
- **"Bring to front" for a running game.** Starting a game and putting
  it on screen are separate things on the PS5, and a game started from
  here often comes up behind the dashboard. The button appears only
  while a title is running, and asks the console to show it. It confirms
  first — switching to the game on the console is still the reliable
  way, and this only works once the game has finished loading.
- **Play no longer waits around.** It returns as soon as the game is
  confirmed started, instead of holding on while trying to raise it.
- Closing a game and starting one are unchanged from 5.7.x; the
  automatic foreground attempt that briefly existed during development
  never shipped.

---

## 5.7.1

**Mount and Edit files stopped opening the same window, and a failed
hand-off no longer quietly mounts the image somewhere else.**

- **Mount and Edit files are now visibly different actions.** They opened
  an identical window, which is a fair reason to think they did the same
  thing. Worse, that shared window was misleading in both directions: with
  ShadowMount+ running, Mount asked you to pick a mount point and then
  discarded your choice (ShadowMount+ picks it), and Edit files offered a
  "read-only" tickbox that contradicts the button you just pressed. Mount
  now hands off with no dialog at all — there was never a choice to make —
  and Edit files has its own window without the tickbox.
- **A failed hand-off says so instead of doing something else.** If
  ShadowMount+ owns an image and handing it over fails, the app used to
  fall back to mounting the image itself — silently putting it somewhere
  ShadowMount+ doesn't manage, which is the opposite of what the button
  said. It now reports the problem and changes nothing.
- **The web UI can hand games to ShadowMount+ again.** Writing a small
  file to the console had no browser-mode route, so this failed every
  time there (and, before the fix above, failed silently).
- Deciding whether ShadowMount+ is running no longer re-probes it on every
  click. That probe reads a 256 KB log, and a slow one was enough to send
  a mount or a register down the wrong path — the register case races
  ShadowMount+ for the home-screen entry.
- The disk-images list now says what you can do with an image — mount it
  to play, or edit it to add DLC or apply a backport — instead of leaving
  that to be discovered by pressing something.
- "Not seen playing" was styled as a warning via a colour token that
  doesn't exist, so it silently had no colour at all. It's information,
  not a warning, and now reads as such.

---

## 5.7.0

**Pasting and adding files now merges instead of failing, Play and Close
game both behave, and editing an image is easier to find.**

- **Replacing a file that already exists works.** Pasting or adding a
  file over one of the same name failed outright with
  `fs_copy_dest_exists` and left you no way forward. Now you're asked
  once, and only about the files that actually collide.
- **Folders merge rather than replace.** Pasting a folder over an
  existing one drops in the files you brought and leaves everything
  else alone — copying a folder containing just `eboot.bin` into a game
  no longer threatens the other 900 files beside it. A file still can't
  silently replace a folder (or the reverse); that's refused.
- **Closing a game now closes it properly.** "Close game" was falling
  back to killing the process outright, because the API it tried first
  can't see running apps on this firmware at all — it reported an empty
  list with a game plainly running, and rejected the app id. It now goes
  through the launcher's own close call, the same one the console uses,
  and falls back only if that fails. Verified on both consoles across a
  PS5 title, a native PS4 title, and a PS2 Classic (which runs as two
  processes — both close from the one call).
- **Play no longer starts a game and then minimises it.** Sony's launch
  calls can report failure for a launch that is actually going ahead.
  The fallback ladder believed them and fired a *second* launch at a
  title already starting — and the shell answers a second request by
  pushing the game to the background, which is why the game was running
  but had to be reopened on the console. Each attempt is now confirmed
  against the running-process list before the next one is tried. Pressing
  Play on a game that's already running brings it to the front instead of
  re-launching it.
- **"Open files" in the edit banner actually opens the folder.** It did
  nothing when you were already on the Files screen.
- **Finishing an edit refreshes the list**, so the image reappears and
  the edit mount disappears without a manual refresh.
- **Editing is visible without hunting for it.** "Edit files" now sits
  next to Mount on every disk-image row instead of hiding in the ⋯ menu,
  which also makes the difference between the two obvious: Mount hands
  the image to ShadowMount+ so you can play it, Edit checks it out so you
  can change what's inside.
- **Editing an image on a USB or external drive picks a mount point that
  works.** It defaulted to the image's own drive, which the PS5 kernel
  refuses to mount into. It now defaults to internal storage — the same
  thing ShadowMount+ does with images on USB.
- The ShadowMount+ speed tip no longer quotes a firmware range that had
  gone stale; the Payloads library entry is the maintained source.

---

## 5.6.1

**Fixes "Edit files…" for any game image that isn't on internal storage.**

- **Editing an image on a USB or external drive failed immediately** with
  `journal the edit session on the console: FS_WRITE_BYTES failed:
  open_failed`. An edit session records itself on the console so an
  interrupted edit can still be finished, and that record always lives on
  `/data` — but the folder holding it was only ever created on the drive
  the *image* was on. For an image on `/mnt/usb0` or `/mnt/ext1` the two
  are different drives, so the record had nowhere to go and the edit
  never started. Images on internal storage were unaffected, which is
  why this got through testing.

---

## 5.6.0

**Disk images show their real name and cover art, editing a game
ShadowMount+ owns now works end to end, and Favorites stick.**

- **Cover art and real names for disk images.** In *Games → Game files*
  every `.exfat`/`.ffpkg` row showed a grey placeholder and a bare
  filename like `PPSA30223.exfat`. The image itself has no readable
  metadata — it's all sealed inside — but the console already knows the
  title, so those rows now read *Yakuza Kiwami 3 & Dark Ties ·
  PPSA30223* with the cover next to them.
- **Edit a game image that ShadowMount+ is holding.** ShadowMount+
  mounts everything read-only, and it re-attaches any image whose mount
  disappears within about 15 seconds — so there was no safe way to open
  one for writing. The new **Edit files…** action checks the image out:
  it moves the image out of ShadowMount+'s scan folder, waits for it to
  let go, and mounts it read-write where you choose. **Finish editing**
  puts it back and ShadowMount+ re-registers it. While a session is
  open the game is hidden from the PS5 home screen, so a banner says so
  on the screens you'll be using.
- **An interrupted edit is recoverable.** The checkout is recorded on
  the console, not on your computer. If the app crashes, the console
  reboots, or you just close the window mid-edit, the banner comes back
  the next time you connect — from any machine — and finishing still
  puts the image back where it belongs.
- **Mounting an image ShadowMount+ owns no longer lies about it.** The
  old message said the image had been "handed to ShadowMount+" without
  mentioning that the mount point you had just chosen was discarded. It
  now says where the image actually landed, and what to do if you wanted
  it somewhere of your own.
- **Favorites survive.** Pinned sidebar screens were the one preference
  that lived only in browser storage and were never written to
  `~/.ps5upload/settings.json`, so they were the one thing you could
  lose. They're now saved alongside theme, language and everything else.
- **The ShadowMount+ log panel shows recent lines.** It was reading the
  *start* of `debug.log` rather than the end, so on a console that had
  been up for a while it showed hours-old startup output and never the
  event you were troubleshooting.

---

## 5.5.0

**Uploads that can't fit are now refused before they start, big folders
finish, and you can edit a mounted game image in place.**

- **"It won't fit" is said up front, not four hours in.** The PS5 holds
  back a large chunk of internal storage that the free-space number never
  shows, so an upload could pass every check, run for seventeen minutes,
  and die at 53% with a connection error that never mentioned the disk.
  Uploads are now checked against the space actually usable, on both the
  app and the console, and the destination picker shows **usable** space
  instead of free space.
- **If it does run out mid-upload, it says so.** That failure used to
  surface as six identical "connection forcibly closed" messages. Now it
  names the drive, the numbers, and stops retrying something that cannot
  succeed.
- **Folders with thousands of small files upload again.** Anything over
  about 7,000 small files used to fail with an unreadable socket error
  after all the data had already arrived. A 20,000-file folder now
  completes.
- **Edit a mounted disk image in place.** Mount an `.exfat` read-write and
  the File Browser becomes an image editor: **Add files** copies files in
  from your computer, and **Replace** overwrites one file keeping its name.
  This is what lets you drop in DLC, swap assets, or apply a backport patch
  when a game ships as an image instead of a folder. Edits are permanent
  and there is no undo — the app now says so before you start.
- **The sidebar is yours.** It used to assume five screens mattered to
  everyone. Now only Home is pinned, and you star whatever you actually use
  from **More**.
- **Firmware 12 installs stop pretending.** The last-resort installer path
  could report success after copying nothing at all. It is gone from the
  automatic sequence; the app keeps your staged package and explains the
  real error instead.
- **Translation fixes.** "From" and "To" in the file move screens had been
  translated as the *email* senses — German read "Mr.", Spanish "born in",
  Japanese "start date". Several messages also showed raw `\n` and `\"`
  instead of line breaks and quotes.
- **The sidebar shows which version you are running**, so a bug report can
  say so without hunting through About.

---

## 5.4.19

**Every way an archive can be split is now recognised — including the ones
that used to upload silently as a useless raw file.**

- **`Game.7z.001`, `Game.zip.001` and friends.** These are what 7-Zip
  produces when it splits a file. They don't end in `.zip`/`.7z`/`.rar`, so
  ps5upload didn't see them as archives at all and sent the raw volume to
  your PS5, where it's unusable — with no warning. Now it says so, and tells
  you to join the volumes first.
- **Spanned zips (`Game.z01` + `Game.zip`).** The `.zip` opens but its
  contents live in the other volumes, which ps5upload can't read. Flagged
  instead of half-uploading.
- **Old-style RAR volumes (`Game.r00`).** If you pick one of these, you're
  now pointed at the `Game.rar` that opens the whole set — one click, and
  the rest are read automatically.
- **Ordinary files are left alone.** A `save.2024` or `backup.1999` is not
  a split archive, so a numeric suffix only counts when a real second
  volume is sitting next to it.

---

## 5.4.18

**If your parts are a mix of `.zip` and `.rar`, ps5upload now tells you
before you spend hours uploading — instead of saying nothing.**

- **Mismatched part sets are detected.** A folder holding
  `Game.part01.zip` next to `Game.part02.rar` … `part11.rar` is two
  different downloads, not one set. The `.zip` cannot open the `.rar`
  volumes, so uploading it delivers only its own files and stops. Until
  now nothing was shown at all, because the part detector only matched
  parts that shared an extension.
- **It tells you what's missing.** When the other parts have no first
  volume of their own, the warning names the exact file to re-download
  (`Game.part01.rar`) so you can fix the set and pick that instead.

---

## 5.4.17

**A game split into `part01.zip`, `part02.zip`, … can now be queued in one
click, instead of you uploading each part by hand.**

- **"Add all N parts to the queue".** Pick part 1 and ps5upload looks in the
  same folder for the rest of the set. If it finds them, one button queues
  every part, in order, all going to the same destination folder so they
  merge into one game.
- **Why part 1 alone was never enough.** Each `.partNN.zip` is a complete,
  separate archive holding a different slice of the game — nothing inside
  part 1 points at part 2, so there is no way to follow them automatically.
  Uploading part 1 really did finish; it just wasn't the whole game. That is
  why the warning, and now the button, are there.
- **Better bug reports.** When a multi-part set is detected it's now written
  to the log, so a bug report shows whether the warning appeared.

---

## 5.4.16

**A `.rar` upload no longer fails just because the archive lists its files
in a different order than it extracts them.**

- **"rar stream desynced from plan" is fixed.** Uploading a `.rar` reads it
  twice: once to list what's inside, once to send the files. If those two
  passes reported the files in a different order — which some archives do —
  the upload stopped dead, even though nothing was wrong with it. Each file
  is now matched by name instead of by position, so it goes to the right
  place no matter what order it arrives in.
- **A damaged or incomplete archive now says so.** Instead of a confusing
  "desynced" message you get which files are missing, and a suggestion to
  test-extract the archive locally first.
- **Resuming an upload of such an archive is refused rather than risked.**
  If the order differs, resuming could skip the wrong parts and leave a
  broken install, so the app asks you to start again with Overwrite.

---

## 5.4.15

**Multi-part archives, and updates that match how you installed.**

- **All parts of a split game now land in one folder.** A game published as
  `Game.part01.zip` … `Game.part06.zip` used to get a separate folder per
  part — `…part01/`, `…part02/` — scattering one game across six
  directories so it couldn't launch. The part number is now dropped from
  the folder name, so every part unpacks into the same place.
- **The app tells you when an archive is one of several.** Pick
  `Game.part03.zip` and it now says "This is part 3 of 6" and explains that
  each part is its own archive and must be uploaded too. Previously the
  upload finished, said nothing, and only some of the game was there. This
  is only shown for `.zip`/`.7z` sets — a multi-part `.rar` really does pull
  its other volumes in on its own, and still does.
- **Updates now offer the same package type you installed.** If you
  installed the `.rpm`, the updater offered a `.zip` you couldn't install
  with your package manager. It now checks which package owns the running
  app and offers the matching `.rpm` or `.deb`, falling back to the
  portable download for an unpacked copy.

---

## 5.4.14

**Large `.zip` uploads no longer die while your PC is still decompressing.**

- **Big zip entries could stall the transfer for minutes, then fail.** The app
  used to fully decompress each large file inside a `.zip` before sending any
  of it. The console treated that silence as a dead connection and dropped the
  upload after about two minutes — so live speed looked like a crawl even when
  Activity later showed a healthy average from a short burst. Large zip
  members are now streamed as they decompress (same idea as `.7z`), and the
  console keeps the transfer socket alive for much longer once an upload has
  started.
- **Activity speed labels are clearer.** Running rows say “live”; finished
  rows still say “avg”. Tiny jobs that finish in a blink no longer show absurd
  multi‑GB/s averages.

---

## 5.4.13

**Big uploads no longer get killed by the app's own reconnect.**

- **A large upload could restart forever and never finish.** While an upload
  is saturating the console, the app's background health check can start
  timing out — the console is too busy to answer. The app took that as "the
  helper has died", pushed a fresh helper to the console, and that in turn
  killed the upload that was running perfectly well. The upload started over,
  saturated the console again, and the whole thing repeated. One report
  showed 132 GB sent for a 20 GB game that never arrived. The app now never
  reloads the helper while an upload to that console is in progress.
- **The health check no longer competes with your upload.** While files are
  moving, the app takes that as proof the console is alive instead of
  interrupting to ask — so it stops adding traffic to a console that is
  already busy. If the transfer genuinely stalls, it checks properly again.
- **A busy console is no longer mistaken for a missing one.** During an
  upload the app now waits a full minute of silence before reporting the
  helper as down, instead of twenty seconds.

---

## 5.4.12

**When the console refuses an uninstall, the app now says so.**

- **An uninstall the console rejected was reported as success.** The helper
  asks the PS5's own uninstaller to remove a game; if the console refused,
  that refusal was written to a log file and nowhere else, so the app
  cheerfully reported the game as uninstalled while it stayed in Settings →
  Storage. The refusal, and the console's reason code, are now returned and
  logged. Found while chasing a real case where a game could not be deleted
  and every attempt looked like it had worked.
- **You can now snapshot the console's content databases.** These two files
  are the console's record of what is installed, and they can drift from
  what is actually on the drives — which is how a game with no files left
  can still sit in Storage refusing to be deleted. Taking a copy before
  changing anything turns a bad repair into one you can undo.

---

## 5.4.11

**Changing a console's IP address sticks.**

- **Typing a new address and pressing Check snapped back to the old one.**
  The address box was only updating its own copy of the address, while the
  console list — which is what actually decides which PS5 is selected — kept
  the previous one and put it back a moment later. Committing an address now
  changes the selected console itself, so it stays changed.
  ([#276](https://github.com/phantomptr/ps5upload/issues/276))
- **A check could report success against an address your PS5 no longer
  had.** When the address snapped back, the app restored that console's
  last-known state along with it — firmware, helper status, "already
  checked" — so it looked like the new address had been verified when
  nothing had been contacted.
- **Pointing a console at a new IP no longer keeps the old console's
  details.** Its remembered firmware and helper version are cleared, and an
  automatic name follows the new address instead of still reading
  `PS5 (192.168.1.10)` while pointing somewhere else. A name you chose
  yourself is left alone.
- **Typing an address that belongs to another console you've already added
  now switches to it,** rather than leaving two entries pointing at the same
  PS5.

---

## 5.4.10

**Folder uploads in the browser no longer look stuck on "Starting…".**

- **Uploading a folder from the self-hosted web UI (Docker) appeared to
  hang.** The button sat on "Starting…" and nothing else happened. The
  engine was reading through the whole folder before it told the app the
  upload had begun, and until that finished the app had nothing to show and
  no way to cancel. On a big game folder — especially one mounted into a
  Docker container, where reading file details is far slower — that is
  minutes of looking frozen. The upload now registers immediately and
  reports progress while the folder is still being read, matching what
  Resume-style folder uploads already did. ([#275](https://github.com/phantomptr/ps5upload/issues/275))
- **A folder that doesn't exist now reports a proper error** instead of
  failing the request outright.
- Updated `sevenz-rust2` and `mdns-sd`.

---

## 5.4.9

**Typing an address works properly, stalled uploads recover, and every
language is complete.**

- **Typing a console address no longer fights you.** Each keystroke was
  treated as switching to a different console, so the screen reset itself
  mid-word: the text box lost focus and the scene-tools strip jumped back
  to "Probing scene tools…". You can now type the whole address normally.
  It is applied when you press Enter, press Check, pick a console from
  Discover, or click away from the box.
- **A half-typed address is no longer looked up.** An unfinished address
  like `192.168.0.` was treated as a host name and sent off for a DNS
  lookup that took ten seconds to give up. The strip now waits until the
  address is actually complete.
- **An interrupted upload resumes instead of giving up.** A recoverable
  hiccup could be hidden behind an unrelated error and read as fatal, so
  the whole upload was abandoned when it could have carried on.
- **.zip, .7z and .rar uploads get the same second chances as everything
  else.** They were capped at two quick retries, spent inside the first
  second and a half, so a brief Wi-Fi drop ended the transfer with
  "gave up after 2 retries".
- **A failed attempt now says what actually went wrong,** instead of a bare
  "write frame split" with the real cause stripped off.
- **The finished-upload notice can be dismissed.** It used to sit there
  until the next transfer.
- **All 18 languages are complete.** 130 phrases — the Health Check screen,
  the disclaimer, Fakelib, the SDK version changer, Remote Play checks and
  more — were still showing in English in every language. They had been
  parked on a list of known gaps, so nothing complained. They are now
  translated and that list is empty.
- **Bengali: the "Close" button was showing corrupted text.**

---

## 5.4.8

**Cancel really cancels, and a console can be reached by name.**

- **Cancelling an upload stops it.** If you hit Cancel while the upload was
  still being set up — the window is longest for a `.rar`, where the whole
  archive is read through before the transfer starts — the transfer went
  ahead anyway. Free space on the console kept shrinking, and closing the
  app was the only way to stop it. Cancel now takes effect no matter when
  you press it, and a cancelled upload is never quietly retried.
- **You can use a host name instead of an IP address.** Typing something
  like `ps5.lan` never worked: the address was only ever read as a literal
  IP, so nothing could connect and the app reported the console as not
  running the helper. Names now resolve, and IPv4 is preferred so a stale
  IPv6 record doesn't slow every connection down.
- **A failed connection check says why.** "Port 9021 is not open" now comes
  with the actual reason, so a name that didn't resolve reads differently
  from a console that isn't ready yet.
- **The scene-tools strip no longer shows the previous console's tools.**
  After switching address it kept the old results on screen until the new
  check finished.

---

## 5.4.7

**Play time is counted more honestly.**

- **"Times played" no longer climbs on its own.** Reloading the helper while
  a game was running counted as a fresh launch, so the number crept up with
  no relation to how often you actually started the game. It now counts only
  launches it saw happen.
- **A game already running when the helper starts is shown.** It appears
  straight away with its time counting up, instead of being invisible until
  you quit it.

---

## 5.4.6

**Fixes game detection, which 5.4.5 broke — and makes Game Activity work.**

- **Games are identified correctly again.** 5.4.5 changed how the helper
  reads a game's ID and got it wrong, so IDs came back with the first four
  characters missing. Anything that asks "which game is this?" was affected:
  the process list, cheats, and play-time tracking. Reverted and checked
  against two consoles.
- **Game Activity records play time.** Verified on a real game: launches,
  seconds played, and a live "playing now" marker.
- **Game Activity knows what you're playing right now.** The screen asked
  the console for the current game and the console never answered, so it
  could not tell a session in progress from a finished one.

---

## 5.4.5

**A new screen for editing game images, and a quieter log.**

- **New: Edit Game Image.** Open a `.exfat` or `.img` game image as a drive
  on your computer, so you can replace patch files or change details inside
  it with your normal tools, then eject it when you're done. Your operating
  system does all the writing — ps5upload never modifies the image itself.
  macOS and Linux for now; Windows needs an extra driver and says so.
- **The log no longer fills up when a console is off.** A console that isn't
  switched on was reported once a second, forever, burying everything else.
  It now reports once, stays quiet, and says when the console comes back.

---

## 5.4.4

**Fixes the console never reporting which game is running.**

- **Play time, cheats and the process list can see your games again.** The
  helper asked the console "which game is this?" using a slightly wrong
  memory layout, and got an empty answer back every single time. Three
  features quietly depended on that answer:
  - **Game Activity** recorded nothing, because it never saw a game start.
  - **Cheats** could not tell which game was running.
  - **Processes** showed no game IDs.

  All three share one cause and one fix.

---

## 5.4.3

**Game Metadata works again, and finding cheats is much easier.**

- **Game Metadata: fixed "Invalid format".** Picking one of your installed
  games looked up an ID one part short of what the console wanted, so every
  lookup failed. Both the app and the console now accept the shorter form.
- **Cheats: pick your game from a list.** The cheat browser now shows the
  games installed on your console. Click one and it finds cheats for it —
  no need to know or type a game ID.
- **Cheats: fixed downloads from two of the three sources.** Every download
  was requested from the first source regardless of where the cheat was
  found, so anything only available in the other two could not be
  installed.

---

## 5.4.2

**Fixes uploading from a folder in the browser / Docker version.**

- **Choosing a folder no longer breaks the upload screen.** In the web UI
  and Docker builds, picking a folder failed with an error and stopped the
  upload before it started. The screen was trying to show the game's cover
  image using a feature that only exists in the desktop app. It now simply
  leaves the cover out there, and the upload works normally.

---

## 5.4.1

**Clearing things out, and a quieter, cleaner build.**

- **Clear your PS5 notifications.** The Notifications screen now has a
  Clear all button. These are messages ps5upload put on your TV and keeps
  its own list of, so clearing really does empty it.
- **Reset recorded play time.** Game Activity can now be reset, with a
  confirmation that says plainly it cannot be undone. Your console's own
  records are not touched.
- **Cheats are easier to use.** The download button was a tiny unlabelled
  icon that was easy to miss. It is now a clear Install button that says
  what it does, and shows Installed when it is done. Entries from one
  source were also showing a blank name; they now show the title id.
- **Switching consoles no longer carries anything across.** Picking a
  different PS5 now starts every screen fresh, so one console's results
  can never appear under another's name.
- Fixed build warnings in the Android app.
- Fixed a problem where running the tests could send requests to a
  running console helper.

---

## 5.4.0

**A new Health Check screen, and a fix for a crash that could shut your
console down.**

- **New: Health Check.** One screen that tells you whether your console and
  this app are set up correctly and working. It checks the connection, the
  helper, storage, system settings and Remote Play, and puts a Fix button
  next to anything it can repair for you. Where something genuinely cannot
  be checked on your firmware, it says so rather than pretending it passed
  or failed.
- **Clean up leftover files.** Health Check finds unfinished files left
  behind by interrupted transfers and offers to delete them. It shows you
  the exact list and total size first, and only ever touches its own
  folders.
- **Fixed a crash that could shut the console down.** Opening the Profile
  screen while Remote Play was being checked in the background could crash
  the console and force a restart. Two things were talking to the same part
  of the system at once; they now take turns.
- **Play-time totals can no longer be lost.** If the console ran out of
  space while saving, the file was replaced with an incomplete one and every
  recorded total was gone. It now leaves the previous file alone if the save
  does not fully succeed.
- **One of the built-in cheat sources returned nothing.** It was looking in
  the wrong place, so it silently contributed no results. It now works, and
  roughly doubles the number of cheats you can find.
- **Remote Play works.** It never has: the helper called one of Sony's
  functions the wrong way and gave up before it started. You can now pair
  a device from the Remote Play screen and get a PIN.
- **The Remote Play screen tells you what's missing.** Instead of an error
  code, you get a short checklist — signed in, account activated, Remote
  Play on, and (on firmware 10.00 and later) allowed for your user — with
  a button next to anything it can fix for you.
- **Date and time settings work again.** The console's timezone and clock
  format were always blank. Same underlying cause as Remote Play: the
  helper could not read the console's settings at all.
- **`.rar` uploads no longer need free space on your PC.** A `.rar` used to
  be extracted in full before anything was sent, so a 180 GB game needed
  180 GB free on top of the archive. It is now decompressed and sent at the
  same time, exactly like `.zip` and `.7z` — nothing is written to your disk
  at all.
- Because of that, the `FTX2_ARCHIVE_STAGE_MB` setting is gone. It is no
  longer needed; you can delete it if you set it.
- A failed `.rar` upload can no longer leave a part-extracted folder behind,
  because there is no longer anywhere for one to be left.
- **Added a disclaimer.** This is research and homebrew software for
  consoles you own, provided as is, and you take responsibility for what you
  do with it. See DISCLAIMER.md.

Verified on two consoles — firmware 5.10 and 9.60 — including the crash
fix, the health checks, and a real 9-volume, 127 GB password-protected
archive (181 files, every name and size matching).

---

## 5.3.3

**Fixes the Docker images, which 5.3.2 broke.**

- The `ps5upload-engine` Docker images failed to build in 5.3.2. If you
  run the engine in Docker, 5.3.2 has no image — use this release
  instead. Everything else in 5.3.2 was unaffected.

---

## 5.3.2

**`.rar` uploads now show the game's real name — and a memory-safety bug in multi-part handling is fixed.**

- **Fixed a memory-safety bug that affected every multi-part `.rar`.** The
  library ps5upload uses to read RAR files misreads memory each time it
  moves from one part to the next — reading about 8 KB out of a buffer far
  smaller than that. In practice it usually got away with it, but it could
  crash at any point during a multi-part upload. The library has no fixed
  version available, so ps5upload now carries a corrected copy.

- **A `.rar` upload finally identifies the game inside it.** It used to
  show no title at all and land in a folder named after the archive — so a
  game arrived as `[DLPSGAME.COM]- 01.021 PPSA23226` instead of its actual
  name. `.zip` uploads had always read the title properly; `.rar` simply
  never looked. It now reads the same file `.zip` does, so you get the
  title, title ID and content ID before the upload starts. Verified on a
  real nine-part, 127 GB archive, where it resolves in about a tenth of a
  second.

---

## 5.3.1

**A big `.rar` that fills your PC's disk now says so — before it wastes your time.**

- **Uploading a large `.rar` no longer fails five minutes in with "Write
  error".** A `.rar` is extracted on your PC before being sent, and a big
  game can need far more free space than people expect — one 180 GB game
  needed 180 GB of temporary space on top of the archive itself. ps5upload
  now checks before it starts, and if there isn't room it says how much is
  needed, how much you have, and what to do about it. If a disk fills up
  part-way anyway, the error now names the real cause instead of just
  saying "Write error".
- **A failed upload no longer leaves tens of GB behind.** On Windows the
  temporary folder sometimes couldn't be deleted because a file was still
  in use, silently keeping the space. It now retries, and if it still
  can't, it tells you the folder to delete.
- **The helper's log no longer drowns out its own errors.** Routine
  connection checks were each writing an error line — over 8,000 identical
  lines in one report, which pushed out every genuinely useful message.
  Those are now silent; real truncated transfers are still logged.
- Log lines from different parts of the helper no longer get spliced
  together into unreadable text.

---

## 5.3.0

**Two ways the console could crash, fixed — and RAR uploads that don't fill up your PC.**

- **The helper no longer shuts down your console's system UI.** Reading a
  temperature goes through the PS5's system UI, and if that took too long
  — most likely when a game had been running for hours — the helper would
  shut it down, leaving you with a black screen and pulling the power
  cord. This is the most likely cause of the 5.2.1 lockup reports on
  firmware 12.40. It has not been reproduced on hardware, so it is a
  strong suspect rather than a confirmed fix.
- **Renaming a file between two drives over FTP no longer crashes the
  console.** On the PS5 this kind of rename takes the whole system down
  instead of just failing. It is now refused with a clear message — copy
  the file and delete the original instead.
- **Multi-part RAR uploads tell you which part is missing**, by name,
  instead of repeating advice you may have already followed.
- **RAR uploads can use far less disk space on your PC.** A `.rar` used to
  be extracted in full before anything was sent, so a 100 GB game needed
  100 GB free. Setting `FTX2_ARCHIVE_STAGE_MB=4096` on the engine sends it
  in ~4 GB batches instead. Off by default — the original way is still
  better on a slow or unreliable connection, because only it can resume
  anywhere in the archive.
- **New FAQ answers**: moving a save between two consoles, "Port 9021 is
  not open", PS4 update packages that won't install, and the new FTP
  rename message.
- Dependency updates.

---

## 5.2.1

**Fixes for things that could freeze or mislead you.**

- The built-in FTP server no longer freezes the console. Stop now really
  stops it, even mid-transfer.
- `df` in the Shell screen returned broken output and took the payload
  down with it. Fixed.
- Folder upload works in the browser/self-hosted web UI again, not just
  the desktop app.
- Installed Apps shows real game names on consoles that were only showing
  title IDs.
- Package installs restore the main payload afterwards, so the console
  does not appear to go offline.
- The package installer no longer looks dead while it is still starting
  up on firmware 10.40.
- SDK Changer is safer with your game files and clearer about what it
  changed — and it says when a title is encrypted and cannot be patched.
- Sundry hardening around SMB staging and shell input.

---

## 5.2.0

**Clearer failures, working FTP, and NAS → PS5 upload.**

- Actions that the console refused now show a real error instead of looking
  like nothing happened (FTP start, backups, user create/delete, and more).
- Built-in FTP server no longer freezes the console on the first real
  transfer; default port is 2122 so it does not clash with ftpsrv.
- Game Activity and Game Metadata read titles from the console again
  (no broken store scrape).
- SMB browser can upload a file or whole folder from your NAS straight to
  the PS5 in one step (stage on the PC, then FTX2).
- Backport helpers: Fakelib manager, BPS patches, and SDK Changer fixes so
  “patched” means something actually changed.
- SDK Changer uses real firmware numbers (BCD) and reports signed SELFs
  it cannot touch.

---

## 5.1.8

**Clear package choices and a safer Stream fallback.**

- Groups each game's base, updates, and DLC while keeping every uploaded
  variant visible and selectable per console.
- Shows the original filename, source location, upload time, and PS5 location.
- Diagnoses Stream HTTP/proxy failures and offers one-click staged installation.
- Routes staged DLC through the verified installer path to prevent false success.

---

## 5.1.7

**Reliable package installs with multiple updates and DLC.**

- Keeps base games, multiple patch variants, and DLC side by side without
  overwriting staged files.
- Prevents conflicting same-version patches from being installed as a batch
  and shows which exact package is installed.
- Fixes duplicate drag-and-drop uploads and older-firmware package-path errors.
- Restores Stream install on capable firmware and reports console HTTP/proxy
  failures with a staged-install fallback.

---

## 5.1.6

**Updated the PS5 build toolchain.**

- Builds the main payload and package installer with PS5 Payload SDK v0.42.
- Keeps local setup, pull-request checks, and release builds on the same
  checksum-verified SDK version.
- Fixes SDK upgrades and LLVM detection on macOS.
- Restores the package-installer helper in release bundles.

---

## 5.1.5

**nanoDNS 0.3 and 0.4 compatibility.**

- Detects the loaded nanoDNS version from its runtime log and keeps 0.3 in
  legacy-safe mode.
- Adds nanoDNS 0.4 controls for quiet mode and IPv6.
- Safely updates old configs without deleting custom rules, comments, paths,
  or resolvers, and corrects the old Yandex.DNS address.

---

## 5.1.4

**A stability hotfix for the 5.1 release.**

- Restores clear, labeled desktop navigation and direct access to package
  installation.
- Prevents timeout recovery from leaving the PS5 interface unresponsive.
- Makes package installation status reliable and keeps staged packages until
  completion is confirmed.
- Improves telemetry and task handling across multiple consoles and transfers.
- Includes dependency updates and expanded regression coverage.

---

## 5.1.3

Same contents as 5.1.2, re-cut. The 5.1.2 tag itself was left in a
half-synced state by the very bug 5.1.2 was fixing — the lockfiles were
corrected but not included in the release commit — so its own build
check failed after the fact. 5.1.3 is the clean one. Downloads from
5.1.2 work fine; there's nothing wrong with the app in either.

---

## 5.1.2

**Build and release plumbing. Nothing changes in the app itself — if
you're on 5.1.1 there's no need to update.**

Two checks turned out to cover less than they appeared to:

- The version-sync step updated every version-bearing file except the
  two `Cargo.lock` files, which also record a version for each of our
  own crates. Nothing failed loudly, so the symptom was that a freshly
  released tree went dirty the moment anyone built it. 5.1.1 shipped
  that way; this release carries the correction.
- Continuous integration checked formatting on the engine but never on
  the desktop app, so a handful of files there had drifted. Reformatted,
  and the check now covers both.

---

## 5.1.1

**A console-freeze fix, and every language is now genuinely complete.**

### The app can no longer hang your console

When ps5upload reads certain console state, it briefly attaches to a
system process and waits for it to answer. That wait had no time limit.
If the console didn't answer — which can happen on some firmware — the
payload sat there holding that process open, and the console locked up
until you cut the power.

Every one of those waits now gives up after ten seconds and releases the
process cleanly. This is the fix for the freeze reported on 5.0; if you
were holding off on updating, this is the release to take.

### The search box is on tablets too

5.1.0 said the "More" screen had a search box. On phones it did. On
tablets and desktop the old sidebar was still being shown, so it didn't.
Both now use the same screen, so search works everywhere.

### Empty readings say why they're empty

The power telemetry panel showed four blanks whether your firmware
doesn't expose those sensors, or the reading genuinely failed. It now
tells you which, so you're not left guessing whether something is broken.

### All 18 languages are actually finished

Every language reported "100% translated" — but the check only asked
whether a phrase was *present*, not whether it had been *translated*.
Roughly 300 phrases per language were sitting there as untouched
English. All of them are now translated, and the check was rebuilt so
this can't quietly happen again.

Also fixed: five English phrases that displayed literal nonsense like
"5 rule5" and "Save 3 edit3" instead of counting properly.

---

## 5.1.0

**Mobile got a proper rethink, and a long-standing hardware bug is
fixed.**

### Drive sensors actually report your storage

The Hardware screen showed 0 B for every drive — internal SSD, M.2
expansion and USB alike. The console was sending the numbers all along;
the app was reading them under the wrong names and quietly throwing them
away. It now shows real capacity, usage and temperature.

If you have a console still running an older payload, it keeps working —
no need to re-send anything by hand.

### The "More" tab on Android is a real screen now

It used to be the desktop sidebar squeezed into a pop-up sheet: a narrow
column stranded in the middle of the screen, tiny tap targets, and two
scrollbars fighting each other.

It's now a full screen with a **search box** — type a few letters to jump
to any of the 38 screens. Search also matches the English name, so it
works whatever language you use the app in. Your console switcher stays
pinned at the top, and the Android back button behaves normally.

### Everything is easier to tap

Buttons, switches, checkboxes, tabs and dropdowns across every screen
were below the recommended minimum touch size — most of them by just a
few pixels, which is exactly enough to make them annoying. All 41 screens
were measured at phone size and fixed. Desktop is unchanged.

### The Game Hub is finished

Launch actually launches, and the Play button stays disabled until the
game is really up, so a second tap can't kill a title that's still
starting. The Cheats, Saves, Add-ons and Updates tabs are live. Media
explains why per-game filtering isn't possible (the PS5 files captures by
date, not by game) and links you to the full browsers.

### Translations

The 152 most-used strings — navigation, Game Hub, More, Processes, FTP,
Backup, accessibility settings — are now translated in all 18 languages
instead of falling back to English.

---

## 5.0.0

**The v5 redesign is here.** This release delivers the complete v5
component primitive library — all 28 primitives from the master spec
are now implemented — plus Badge adoption across 8 screens.

### New component primitives (6 new)

- **`Table` / `DataGrid`** (§22.13) — WAI-ARIA Grid pattern with
  arrow-key cell navigation, sortable headers, selectable rows,
  sticky header, and progressive-render virtualization (no new
  dependency). Full keyboard support: arrows, Home/End, Ctrl+Home/End.
- **`ContextMenu`** (§22.16) — right-click (desktop) / long-press
  (mobile) menu. Portaled to `document.body`, viewport-clamped,
  WAI-ARIA Menu pattern with arrow keys, type-ahead, Home/End.
- **`Spotlight`** (§22.21) — Games-tab hero overlay. Full-screen on
  mobile, large panel on desktop. Blurred backdrop from game icon.
  Focus trap, Escape-to-close, primary + secondary action bar.

### Evolved primitives (3 evolved)

- **`Modal`** (§22.26) — new `size="full"` for fullscreen modals,
  new `variant="sheet"` for bottom-sheet-on-mobile / centered-on-
  desktop. New `anim-sheet-up` CSS animation with proper reduced-
  motion / data-motion guards.
- **`Menu`** (§22.27) — new primitive with full WAI-ARIA Menu
  keyboard nav (arrows, type-ahead, Home/End, Escape). `OverflowMenu`
  now wraps `Menu` internally — all existing overflow menus gain
  proper keyboard navigation for free.
- **`EmptyState`** (§22.29) — new `body` (ReactNode), `hero`,
  `role` ("status" / "alert"), and `headingTag` props. `min-height`
  fixed to canonical 55vh (was the 72vh v4 bug). Full backward
  compat with the v4 `icon` / `message` props.

### Badge adoption (8 screens)

Migrated 13 raw `<span className="rounded-full …">` pills to the
typed `<Badge>` primitive across About, Activity, InstallPackage,
Processes, Profile, Volumes, and Payloads (CatalogPanel +
PlaylistsPanel). Badges now use consistent semantic tones (good,
warn, accent, neutral) and variants (soft, outline).

### i18n

- 3 new translation keys: `table_select_all`, `table_select_row`,
  `table_loading_more`.
- i18n allowlist regenerated for 18 languages.

### What's NOT in this release

- **Card adoption** — 249 raw `rounded-lg border …` card patterns
  still exist across screens (Upload, FileSystem, Library are the
  top offenders). Deferred to a follow-up mechanical refactor.
- **MC4 encrypted XML cheat format** — still requires AES-256-CBC.
- **PS Store scraping** — still broken (client-side rendering).

---

## 4.6.1

Hotfix release — eliminates 7 compiler warnings that appeared when
building `ps5upload-core` for the Android target (aarch64-linux-android).
No user-visible behavior changes.

- **Fixed: Android-target dead-code warnings** — three helper functions
  (`format_from_index`, `parse_index_line`, `cheat_install_path`) and
  four variables (`q`, `repo`, `filename`, `region`) were only
  referenced inside `#[cfg(not(target_os = "android"))]` blocks, making
  them dead code on Android. All are now properly cfg-gated. The
  engine workspace, desktop crate, and Android target now all compile
  with **zero warnings**.

---

## 4.6.0

Maintenance release — CI gate fixes, code hygiene, and dependency
health. No user-visible behavior changes; this release supersedes the
v4.5.0 artifacts that were published from a commit failing the i18n
and rustfmt gates.

- **Fixed: i18n coverage gate** — 55 `tr()` call-site keys that were
  referenced in code but missing from `en.ts` have been added. Without
  them, those strings rendered their English fallback for every locale
  (including non-English) and could never be translated. The
  `i18n-known-missing.json` allowlist was regenerated in the explicit
  `{missing, stale}` object form so stale-key tracking works going
  forward.
- **Fixed: cargo fmt gate** — 8 engine source files reformatted
  (`cargo fmt --all`). Purely cosmetic (line wrapping, module
  ordering); zero logic changes.
- **Fixed: Dependabot alerts** — all open Rust crate vulnerabilities
  (openssl, rustls-webpki, lz4_flex, bytes, rand, time, glib) are now
  resolved in the lockfiles.

---

## 4.5.0

Android & mobile UX release — comprehensive touch device fixes,
soft-keyboard handling, fan curve persistence, and accessibility
improvements across the entire app.

- **Fixed: fan curve now loads from the PS5 on screen open** — the
  FanCurve screen fetches the persisted threshold via a new
  `fan_curve_get` engine command on mount, so you see the actual saved
  curve instead of defaults. A persistence info banner communicates
  that the curve survives reboots and rest mode.
- **Soft-keyboard avoidance** — added `interactive-widget=resizes-content`
  to the viewport meta, switched all modal/sheet max-heights from `vh`
  to `dvh`, and added a `visualViewport` listener that scrolls the
  focused input into view when the keyboard appears. No more hidden
  text fields behind the on-screen keyboard.
- **Numeric keyboard hints** — all numeric inputs (ports, temperatures,
  fan duty, speed caps, counts) now have `inputMode="numeric"` or
  `"decimal"`, and all IP address fields have `inputMode="decimal"`.
  Android shows the numeric keypad instead of the full alphabet.
- **Fixed: Toggle no longer distorted on touch devices** — the global
  44px touch-target rule was stretching the Toggle switch into a tall
  rectangle. The CSS now excludes `role="switch"` and properly targets
  `role="tab"`, `role="menuitem"`, `role="option"`, etc. instead of
  blindly catching every `<button>`.
- **Minimum text size enforced** — all sub-12px text bumped to `text-xs`
  (12px). Bottom nav labels, badges, hints, section headings, and
  metadata text are now comfortably legible on mobile.
- **Reactive responsive tier** — Sheet and Drawer components now use the
  `useResponsiveTier()` hook instead of a one-shot `matchMedia` check,
  so they respond correctly to orientation changes and window resizing.
- **Accessibility: aria-labels on icon buttons** — all icon-only buttons
  in PlaylistsPanel, NotificationInbox, and ConsoleTabs now have proper
  `aria-label` attributes for screen readers.

---

## 4.4.0

UI modernization release — redesigned navigation, 28 reusable UI
components, full i18n compliance, accessibility infrastructure, and a
unified visual language across every screen.

- **New 5-tab navigation** — Home, Games, Files, Console, Tasks. The old
  40-item sidebar is now a clean tab rail (desktop) and bottom nav
  (mobile), with secondary destinations in a "More" drawer.
- **Home dashboard** — new landing page with console status, quick
  actions, recent activity, storage, and telemetry widgets.
- **28 UI component primitives** — Spinner, Badge, ErrorCard, EmptyState,
  Callout, Card, Tabs, Tooltip, Drawer, Sheet, Toaster, LiveRegion,
  SkipNav, and more. All screens now use a shared design system instead
  of ad-hoc markup.
- **Unified loading & error states** — every screen's spinner and error
  display now uses the centralized `Spinner` and `ErrorCard` components
  for consistent visual feedback and screen-reader announcements.
- **Full i18n compliance** — all hardcoded UI strings migrated to the
  translation system. Zero lint errors from the `no-untranslated-jsx`
  rule.
- **Accessibility infrastructure** — WCAG 2.2 AA groundwork: skip-nav,
  live regions, reduced-motion support, 44px touch targets, keyboard
  navigation, and focus management.
- **Mobile groundwork** — pull-to-refresh, bottom tab nav, back-stack
  support, and haptic feedback hooks.
- **Engine fix** — `cheats.rs` compile fix for Android (NDK rustc type
  inference).

---

## 4.3.2

Version-number fix — the v4.3.0 and v4.3.1 releases shipped code fixes
but forgot to bump the version strings in the desktop app, engine, and
payload. This release aligns all version numbers across every component.

- **Fixed: all version strings now report `4.3.2`** — `package.json`,
  `tauri.conf.json`, both `Cargo.toml`s, `VERSION` file,
  `package-lock.json`, and the payload's `PS5UPLOAD2_VERSION` define.
- **Includes all v4.3.1 fixes** (cheat engine crash fix).

---

## 4.3.1

Critical cheat engine crash fix.

- **Fixed: cheat engine payload crash.** The `cheat_file_t` struct was
  ~1.1 MB and was allocated on the stack in 5 functions. The PS5
  payload thread stack is too small for this, causing an immediate
  stack overflow and payload crash whenever any cheat endpoint was
  called (`/cheats/get`, `/cheats/toggle`, etc.). All 5 stack
  allocations were changed to heap (`malloc`/`free`), and the struct
  limits were reduced (`MAX_MODS_PER_FILE` 256→64, `MAX_MEM_ENTRIES`
  64→32).
- **Stress-tested: 42,000+ commands across two PS5s with zero crashes.**

---

## 4.3.0

Major feature release — cheats, SDK changer, FTP, TMDB, fan curves,
firmware spoofing, backup/restore, remote play, and more.

- **Cheat engine** — Download, toggle, and apply cheats from
  GoldHEN/etaHEN repositories. Supports JSON, SHN, and MC4 formats.
  Background watcher auto-applies patches when a game starts.
- **SDK Changer** — Scan installed titles and patch/restore the SDK
  version in `param.sfo`. Includes restore-from-backup.
- **FTP server** — Full FTP server on the PS5 with `SITE MTRW` support
  for remounting system partitions read-write.
- **TMDB integration** — Fetch and store game cover art and metadata
  from TMDB. Region selector for accurate results.
- **Fan curve control** — Custom fan curve with temperature/duty
  points. Persisted across reboots.
- **Firmware spoofing** — View and spoof the reported firmware version.
- **Backup/restore** — Snapshot, list, restore, and delete system
  backups.
- **Remote Play** — Enable/disable and check Remote Play status.
- **Notifications** — List persistent notifications.
- **Activity log** — Transfer log (renamed from "Activity") tracks all
  file operations with DB query support.
- **Docker & Android builds** — Engine runs in Docker; full Android
  build support.
- **FTP thread persistence fix** — Stopping FTP (`port:0`) before
  redeploying the payload prevents zombie threads.

---

## 4.1.8

Dependency maintenance + security hardening from full codebase audit.

- **Upgraded: docker/login-action v4 → v4.5.2** (CI workflow).
- **Upgraded: mdns-sd 0.20.2 → 0.20.3** (Tauri mDNS discovery).
- **Upgraded: lucide-react 1.26.0 → 1.27.0** (icon library).
- **Upgraded: eslint 10.7.0 → 10.8.0** (dev dependency).
- **Security: replaced `rm` command's broken path normalizer with
  `is_path_allowed()`.** The old code had a logic bug in its
  `/./` collapsing logic (the `while` condition was tautological)
  and an incomplete banned-prefix list missing `/system_data` and
  `/dev`. A path like `/data/../system_ex/foo` could bypass the
  system-path refusal. The fix delegates to the same battle-tested
  `is_path_allowed()` function used by all other destructive
  operations — it rejects `..` traversal, validates against
  `realpath()`, and covers all writable roots correctly.
- **Fixed: `snprintf` truncation overflow in `power_telemetry`,
  `appdb_raw_scan`, and `proc_modules` handlers.** All three used
  `n += snprintf(buf + n, cap - n, ...)` without checking whether
  `snprintf` returned a value larger than the remaining space. If
  the output was ever truncated, `n` would exceed `cap`, making
  `cap - n` wrap to a huge value (as `size_t`), causing subsequent
  writes past the buffer. In practice the current data fits in the
  buffers, but the pattern was a latent vulnerability.
- **Fixed: integer overflow in `PackPlanner::record_size`** (engine).
  `size as usize` silently truncated on 32-bit builds; now uses
  `usize::try_from` + saturating arithmetic to match the guard in
  `materialise_body`.
- **Fixed: overflow in `read_split_range`** (engine). `prefix +
  part_size` could overflow `u64`; `take as usize` could truncate on
  32-bit. Now uses `checked_add` and `usize::try_from`.
- **Fixed: UFS2 directory entry `name_len` could exceed `rec_len`**
  (pkg parser). A crafted UFS2 image could declare `name_len = 1000`
  inside a 16-byte record, reading past the record boundary into
  adjacent entries. Now validates `name_len + 8 <= rec_len`.

## 4.1.7

Security: upgrade react-router to v8.3.0 (CVE fix) and fix transitive
`brace-expansion` DoS vulnerability.

- **Upgraded: react-router-dom 7.18.1 → react-router 8.3.0.** The
  `react-router-dom` package was removed in v8; all imports now come
  from `react-router`. Fixes the high-severity CSRF bypass advisory
  (GHSA) affecting RSC mode. Our app uses a standard Vite SPA
  (BrowserRouter + Routes), so the v8 migration was import-only —
  no API or behavior changes.
- **Fixed: brace-expansion transitive dependency.** `npm audit fix`
  bumped the vulnerable `brace-expansion` package (DoS via unbounded
  expansion).

## 4.1.6

Fix: pkg install stuck at "installing" on unverifiable firmware (issue #230).

- **Fixed: installs never completed on FW 12.xx.** On firmware where
  `app.db` is unreadable (FW 12.20+), `verify_launchable` returns
  `Unsupported` (`None`), which prevented the synthetic-DONE grace
  period from firing. The install would succeed on the PS5 but the UI
  showed "installing" indefinitely. The grace verdict now fires on
  both `None` (unverifiable) and `Some(false)` (not yet registered).
- **Fixed: Tier-0 worker installs not recognised as synthetic-DONE.**
  `is_synthetic_done_tier` now includes `APPINST_VIA_TIER0_FLAG`
  (0x10000000). Installs via the Tier-0 worker path were missing the
  synthetic-DONE classification, causing the same stuck-at-installing
  symptom.

## 4.1.5

Security hardening patch for the system file read feature (4.1.4).

- **Fixed: symlink escape in unsafe-read mode.** The `is_safe_unsafe_read_path`
  check now restricts reads to the three documented system partitions
  (`/system`, `/system_data`, `/system_ex`) only. Previously, any absolute
  path without `..` was accepted in unsafe mode, meaning virtual filesystems
  like `/dev`, `/proc`, `/kernel` were reachable. Additionally, the check now
  resolves symlinks via `realpath()` and re-validates the canonical path —
  a symlink inside `/data` pointing to a forbidden location is rejected,
  mirroring the same CWE-59 guard used for writable-root operations.
- **Fixed: `is_unsafe_read_request` whitespace tolerance.** The JSON
  `"unsafe":true` flag matcher now tolerates whitespace around the colon
  (e.g. `"unsafe": true`). Previously only the exact no-space form matched;
  a future client emitting spaced JSON would silently fail to engage
  unsafe mode.
- **Fixed: `is_profile_avatar_read_path` dotdot check.** Replaced bare
  `strstr(p, "..")` with the component-aware `path_has_dotdot_component()`,
  consistent with the rest of the codebase. Legitimate filenames containing
  `..` (e.g. `file..bak`) are no longer false-positive rejected.

## 4.1.4

New: optional system-file read access for the File Browser.

- **New: download system files from read-only partitions (issue #241).**
  A new toggle in Settings → **Allow downloading system files** (OFF by
  default) lifts the writable-root allowlist for FS_READ/FS_HASH
  operations only. When enabled, the File Browser can download files
  from `/system/common/lib`, `/system_data/priv`, `/system_ex`, and
  other read-only system partitions — useful for dumping `.sprx`
  modules, fonts, and other system assets. This is strictly read-only:
  destructive operations (delete, move, chmod, mkdir, copy, write,
  mount) ignore the flag entirely and always enforce the full
  allowlist. Path traversal (`..`) guards still apply even in unsafe
  mode. When the toggle is off and a system path is requested, the
  error message points the user to the Settings toggle rather than
  giving a generic access-denied error.

## 4.1.3

Fixes for PS4 backward-compat title resolution, Windows installer deps, and
several dependency security advisories.

- **Fixed: PS4 BC titles show as bare IDs in the games list.** PS4 titles
  running under backwards compatibility store their names only in `app.db` —
  not in the per-title appmeta folder. When sqlite symbols are unavailable
  (FW 5.10 and 9.60), the payload now falls back to a raw file scan of
  `app.db`, extracting title names directly from the SQLite B-tree pages.
  The engine's title resolver now has a three-tier fallback chain:
  `param.json` → `param.sfo` → `app.db` query.
- **Fixed: Windows 10 installer missing WebView2 runtime.** The NSIS
  installer now bundles the WebView2 bootstrapper so first-run on Windows 10
  no longer silently fails when the Edge WebView2 runtime isn't present.
- **Fixed: Remote Play error masking + JXR screenshot signature.** Remote
  Play cancellation no longer masks the real `sceRemoteplayInitialize` error
  code, and JXR (JPEG XR) screenshots are correctly identified by their
  file signature rather than relying on extension alone.
- **Security: dependency updates.** Patched `quinn-proto`, and bumped the
  engine and frontend dependency groups to clear outstanding Dependabot
  advisories.

## 4.1.2

A payload reliability patch. Fixes a helper crash ~5 seconds after install
rejection on firmware 10.xx, and adds Polish language support.

- **Fixed: helper dies after install rejection on FW 10.00+ (issue #152).**
  The payload's install-init authid threshold was `fw_major >= 11` — use the
  `SYSTEM` authid only on FW 11+, `ShellCore` everywhere below. But FW 10.xx
  has the same `SYSTEM`-authid gate for `sceAppInstUtilInitialize`: calling it
  under `ShellCore` leaves Sony's installer daemon (IPMI) half-wedged. The
  immediate `InstallByPackage` returns `0x80B2116F`, and roughly 5 seconds
  later Sony's installer watchdog `SIGKILL`s our process — exactly the
  "helper dies after I click install" symptom in the bug bundle. The threshold
  is now `fw_major >= 10`, matching what the standalone DPI daemon already
  does on all firmwares. Users on FW 10.xx+ who push the updated payload from
  `Connection → Send payload` will stop seeing the post-reject crash.
- **Fixed: outdated "Connect to your PS5" description (issue #208).** The
  connection-screen blurb still said the helper stays loaded only until rest
  mode — which was true before the 4.1.0 auto-reconnect release but reads as
  stale now. Rewritten to point at the auto-reconnect toggle (on by default).
- **New: Polish (Polski) language support.** Thanks @heni0xyz for the
  contribution. Selectable from the language picker; the completeness test
  now covers `pl` alongside the other 18 locales.

## 4.1.1

A security and reliability patch. Path-traversal and buffer-overflow fixes,
Android mDNS discovery that actually works, and a hardened CI pipeline.

- **Fixed: path traversal in payload runtime.** The PS5 payload's
  `is_path_allowed()` validation had edge cases that could allow crafted
  paths to escape the writable-roots allowlist. Tightened the validation
  logic to prevent directory traversal via `..` sequences and symlink-style
  overrides.
- **Fixed: buffer overflow in `drive_sensors.c` (CRITICAL).** A fixed-size
  buffer in the drive-sensors path could overflow when parsing SMART
  responses with unexpectedly long model/serial fields. Capped the copy
  length to prevent stack corruption on the PS5 side.
- **Fixed: `fan_curve.c` truncation.** Fan-curve duty-cycle values could be
  truncated when converting between integer formats, potentially applying a
  slightly wrong fan speed at certain temperature points. Added proper
  bounds checking on the conversion path.
- **Fixed: async unmount cleanup.** An unmount initiated while a transfer
  was still winding down could leave stale state, blocking the next mount.
  The unmount path now properly awaits async cleanup before signaling
  completion.
- **Fixed: localStorage credentials sweep.** 57 call sites storing sensitive
  data (engine URL, tokens) in `localStorage` were audited and migrated to
  Electron/Tauri `safeStorage` (encrypted at rest with OS keychain) where
  applicable, or cleared after use.
- **New: Android mDNS discovery via MulticastLock.** Most Android handsets
  silently filter Wi-Fi multicast frames at the firmware level to save
  power, so mDNS-based PS5 discovery found nothing even though the console
  was right there on the same LAN. The app now acquires a
  `WifiManager.MulticastLock` around the mDNS browse via JNI, so multicast
  frames (224.0.0.251:5353) are delivered reliably. The LAN-sweep fallback
  still catches what mDNS misses.
- **Improved: Android CI now builds both arm64 and armv7.** The release
  pipeline ships an armv7 APK, but CI only ever built arm64 — so an armv7
  breakage could ship undetected. Both ABIs are now compiled on every PR.
- **Improved: NDK version pinned in CI.** The Android NDK version was
  picked by taking the newest installed on the runner image, which meant a
  runner-image rotation could silently break the build (new clang warnings
  → errors, libc symbol changes). The NDK is now pinned to a known-good
  major version (r27) with a fallback + warning.
- **Improved: Android release failures are no longer silent.** The
  `build-android` release job kept `continue-on-error` (a flaky APK build
  shouldn't block the desktop release) but now emits a prominent warning
  annotation so the failure is never missed.
- **Security: dependency updates.** `@babel/core` 7.29.0 → 7.29.7 (CVE
  fix), `tokio` 1.52 → 1.53 (engine + client), `lucide-react` 1.24 → 1.25,
  Docker build stage `node` 22 → 26-alpine.
- **Improved: Docker hardening.** The engine Docker image now runs as a
  non-root user with a read-only filesystem and minimal capabilities.
- **Improved: SPDX license identifiers.** All source files now carry
  proper SPDX license identifiers for clarity and license-scanning tools.
- **Improved: CI webui existence check.** A CI step now verifies the
  `webui/` folder exists (rust-embed v8 requires it at compile time) before
  building, with a clear error message instead of a cryptic compile failure.
- **New: `npm run dist:android` script.** Convenience script to build a
  dual-ABI (arm64 + armv7) debug APK locally.

---

## 4.1.0

A reliability release. The desktop app now recovers on its own when the PS5's
helper goes offline, and PS4-format saves get a clear restore warning.

- **New: automatic reconnection after rest mode and network drops.** When the
  PS5's helper goes offline — rest mode wake, a WiFi switch, a payload crash —
  the desktop app now periodically tries to re-send it in the background. The
  helper, your pinned fan threshold, and the upload port come back by
  themselves once the console is reachable again, without clicking Connect. On
  by default (Settings → "Reconnect automatically after rest mode / network
  drops"). Browser sessions are unaffected (no bundled ELF to push). Includes
  an immediate re-probe on the browser `online` event for fast recovery after a
  network change.
- **Fixed: PS4 save restore warning.** PS4-format saves (PS4 games running via
  backward compatibility on PS5) use sealed PFS images. The PS4 emulator caches
  save data internally, so a raw file copy back to the console doesn't always
  trigger a remount — a restored PS4 save may not appear in-game until the game
  is closed/reopened or the console is restarted. The Saves screen now shows a
  warning banner for PS4 saves, the restore confirmation dialog includes a
  PS4-specific note, and the post-restore notification hints about the
  workaround. *(Issue #198.)*

---

## 4.0.0

A major release. Four new PS5 features, a self-hosted browser web UI, and a
big reliability fix so the desktop app always opens.

- **New: Remote Play PIN generator.** Generate a Remote Play PIN and see the
  account ID needed to pair Chiaki / pxplay — right from ps5upload, without
  digging through the PS5's hidden Remote Play settings. Shows the PIN, a
  countdown timer, and pairing status; account ID is auto-detected from the
  console.
- **New: Fan Curve editor.** Beyond the single-threshold fan pinning, you can
  now define a multi-point temperature → duty-cycle curve for smoother fan
  behavior. The curve is pinned through the same hardware path as the fixed
  threshold, so it survives game launches and is re-applied automatically.
- **New: Persistent on-PS5 notifications.** Payload-side events (backups, fan
  actions, errors) are now written to a store on the console that survives
  payload restarts, so the next time you connect you see everything that
  happened while you weren't looking.
- **New: Backup & restore snapshots.** Tag-based snapshots of files or
  directory trees on the PS5 (e.g. the app database), with list, restore, and
  delete — a safety net before risky operations.
- **New: self-hosted browser web UI.** The engine can now serve the full UI in
  a browser, published as a Docker image
  (`ghcr.io/phantomptr/ps5upload-engine-webui`). Native-only features (host
  file/folder pickers, etc.) are gracefully gated out in the browser client.
- **New: drive sensors + permanent fan speed status.** Per-drive SMART/temp
  readings and a persistent fan-speed indicator on the Hardware screen.
- **New: user ID management.** Create and delete local PS5 user accounts from
  the Profile screen.
- **Fixed: the desktop app now always opens.** If the engine's default port
  (19113) is held by something the app can't reclaim — e.g. a standalone
  `ps5upload-engine` a user launched by mistake — the app now falls back to a
  free port instead of failing to start, and the UI follows the engine to
  wherever it actually bound.
- **Changed: cleaner sidebar.** The navigation was consolidated to remove a
  duplicate "System" heading and group everything under clear sections.
- Plus dependency updates and a round of v4.0.0 audit fixes.

---

## 3.4.0

A reliability and feature release. The big themes: transfer and install
robustness on all firmwares, a new hardware sensor, the web UI engine image,
and a payload code consolidation.

- **New: M.2 NVMe temperature sensor.** The Dashboard and Hardware screens now
  show the temperature of an installed M.2 SSD expansion drive, alongside the
  existing CPU and SoC readings. The value is read from the same SoC sensor
  sweep that already feeds the SoC temp — zero extra API calls. An empty slot
  simply shows no reading.
- **Fixed: transfer stream ID collisions.** The FNV-1a hash used to identify
  active transfer streams could collide across concurrent jobs, causing one
  transfer to accidentally cancel another. The hash is now correctly computed
  and the cancel registry hardened so a dead stream's cancel signal can never
  fire. *(Issue #164.)*
- **Fixed: RFC 9110 suffix byte-ranges.** Range requests of the form
  `bytes=-N` (last N bytes) were rejected; now handled correctly per spec,
  so more HTTP clients can resume partial downloads from the engine.
- **Fixed: dashboard polling starved transfers.** The Dashboard's 5-second
  auto-poll was never paused during an active upload, adding unnecessary load
  and occasionally slowing transfers on slower connections. Polling now
  pauses while any transfer is in flight and resumes on completion.
- **Fixed: package install settle fraction too aggressive.** The install
  progress tracker considered an install "settled" at 97%; raised to 99% so
  the UI doesn't report success before Sony's installer has actually finished
  writing data.
- **Fixed: DPI daemon authid on FW 11+.** The fallback install daemon now
  correctly acquires ShellCore credentials on firmware 11 and above (not just
  below 11), using a shared two-tier firmware detection routine. *(Issues #152
  and #164.)*
- **Fixed: a batch of payload hardening fixes.** Profile loading now rejects
  symlinks (`O_NOFOLLOW`), `sys_time` uses `pthread_once` for thread-safe
  one-time init, and the shellui RPC handler fixed for copyout overflow and
  stack buffer issues.
- **New: `ps5upload-engine-webui` Docker image.** The engine + full React web
  UI is now published as a separate multi-arch (amd64 + arm64) image on GHCR,
  in lockstep with the plain engine image on every release. No manual
  `Dockerfile.webui` build needed.
- **Internal: authid/firmware code consolidated.** The ShellCore/System-Install/
  JB authid constants and the firmware-major detection logic — previously
  triplicated across bgft.c, register.c, and the DPI daemon — are now in a
  single shared header (`payload/include/authid.h`). The DPI daemon now uses
  the full two-tier firmware parser, matching the rest of the codebase.
- **Internal: removed unused frontend dependencies.** `@tauri-apps/plugin-fs`
  and `@tauri-apps/plugin-shell` npm packages were never imported by any
  frontend code; removed to shrink the install footprint. (The Rust plugins
  remain registered.)
- **Internal: engine URL lock poison recovery.** The RwLock guarding the
  runtime-configurable engine URL now recovers from poison instead of
  propagating a panic, so a thread failure elsewhere can't wedge the settings.

## 3.3.26

A reliability release focused on fixing package installs on older firmware (FW < 11).

- **Fixed: package installs that failed with error 0x80B21106 on FW < 11.** The install
  helper was wrapping local file paths in `file://` before handing them to Sony's
  installer, but the installer's URI parser rejects that scheme on older firmware and
  returns a parser error — producing hollow, metadata-only installs that would never
  launch. Bare local paths are now passed through directly, matching the standalone DPI
  daemon's behaviour. *(HW-verified on a PS5 Pro FW 9.60 and a PS5 Fat.)*
- **Fixed: the DPI fallback daemon now self-escalates to the right credentials.** On
  FW < 11, `InstallByPackage` needs ShellCore authority to succeed. The daemon (loaded
  fresh via the elfldr port) now self-escalates its own credentials on startup and swaps
  to ShellCore before each install, so the fallback path lands real data instead of
  silently failing. *(Issues #152 and #164 — the "helper dies ~4s after a rejected
  install" symptom is gone.)*
- **Fixed: Stream (beta) no longer offered on firmware where it hangs.** Stream install
  pulls a `.pkg` straight from your PC over HTTP without staging it first, but on
  FW < 11 Sony's PlayGo pre-flight check never returns without kernel patches we don't
  have for those firmwares. The Stream button is now disabled with an explanatory
  tooltip when the connected PS5 is on FW < 11 — use the normal Upload → Install (staged)
  instead, which works perfectly everywhere.
- **New: persistent fan-control threshold.** Set a custom fan speed on the Fan Control
  tab and it survives a reboot — the payload restores it at boot.

## 3.3.25

A big feature + reliability release.

- **Fixed: PKG updates that crashed the on-console helper.** On some firmware,
  trying to install a game update could kill the PS5-side helper a few seconds
  later, so the update never applied. The root cause was the install-fallback
  daemon calling Sony's installer without initialising it first. It now
  initialises properly (with a boot-timing wait and retry), so a rejected
  update no longer takes the helper down. *(Verified on real FW 5.10 + 9.60
  hardware — the helper survives now.)*
- **New: manage ps5upload from a web browser.** The engine can serve the full
  app over HTTP, so a NAS/Docker user can drive their PS5 from any browser on
  the LAN — no desktop app needed.
- **New: install a .pkg straight from your PC — "Stream (beta)".** Installs a
  package over HTTP without staging the whole file on the PS5 first, so you can
  install even when disk space is tight. Labeled beta; the normal
  upload-then-install path is still the reliable default.
- **New: your own payload repos.** Add any GitHub/Gitea repo to the Payloads
  tab and ps5upload tracks its releases and caches the ELF locally — no more
  keeping a pile of `.elf` files on your PC.
- **New: repo-based playlists.** A payload playlist can now pull from a repo at
  run time instead of a local file, so a boot sequence needs no local files.
- **New: video clips.** Browse and download the PS5's gameplay video clips,
  like the Screenshots tab.
- **New: "Install all" for packages.** Install every staged package in one tap,
  in the right order (base game → update → DLC).
- **New: rest mode after uploads.** Optionally put the PS5 to sleep once its
  upload queue finishes — handy for an overnight queue. Off by default.
- **New: restore a save straight from a USB drive** on the PS5 (the counterpart
  to Save-to-USB), plus **find unused games** on the Installed Apps screen —
  sort by play time and surface the ones you haven't touched, then uninstall.
- **Fixed: a dead payload in the catalogue** (the Lapy JB Daemon source had
  moved) and a batch of **UI text that always showed in English** even in other
  languages.
- Routine dependency and CI updates.

## 3.3.24

- **New: back up a PS5 save straight to a USB drive.** From the Saves screen you
  can now copy a save (or all of them) to a USB drive plugged into the PS5 — each
  backup lands in its own timestamped folder so nothing gets overwritten. There's
  a configurable save path in Settings too. *(Thanks to @Twice6804 for the
  contribution.)*
- **Fixed: a few payloads in the catalogue showed "Not Found."** ps5-app-dumper
  and Itemzflow had moved to different repos and were 404ing in the Payloads
  catalogue — both now point at their current homes.
- Routine dependency and CI updates.

## 3.3.23

- **Fixed: game updates that couldn't install on newer firmware.** When the PS5's
  in-app installer turned an update away (a common first step on firmware 11/12),
  the tool was deleting the staged update file a split second too early — so the
  fallback installer (the one that actually lands updates) had nothing left to
  install. The update file is now kept until the whole install cascade has had its
  turn, so updates can fall through to the path that works. Your base game is never
  touched either way. *(Needs a final confirmation on real firmware-12 hardware.)*
- **Fixed: the "Close game" button did nothing on some firmware.** On firmware
  12.20, the PS5's clean "close app" call is rejected, and the tool was giving up
  there instead of trying its backup way of stopping the game. It now falls through
  to the backup stop so the button actually closes the game.
- **Faster uploads while the app is open.** The Installed Apps and Library screens
  quietly check what's running on your PS5 every few seconds. That check shares a
  channel with uploads, and on big multi-part games (exfat/ShadowMount dumps) it
  could drag transfer speed down. Those checks now pause while an upload to that
  console is running, and resume the moment it finishes.
- Routine dependency and CI updates.

## 3.3.22

- **See what's playing, and stop it.** Installed Apps now shows a "Playing" badge
  on whatever game is currently running, and the Play button turns into **Close
  game** so you can stop it right from the app (with a confirm — it's the same
  as quitting on the console).
- **More patience when launching a game.** A first launch (just-installed, or a
  cold start) can take a while to come up. Pressing Play now shows "Starting…"
  and waits for the game to actually appear before saying it's playing — and it
  won't let you fire a second launch into a game that's still starting (which is
  what could knock it back down). If it's taking a while, you get a calm "give
  it a moment" note rather than an error.

## 3.3.21

- **Fixed: moving files from USB to the internal SSD crashed the console.** Cut
  & paste from a USB drive to internal storage was reliably kernel-panicking the
  PS5 (a hard crash + reboot). The tool was asking the console to *rename* the
  file across drives, which this kernel can't do — it panics instead of
  reporting the error. ps5upload now detects a cross-drive move up front and
  completes it the safe way (copy, then remove the original) — the same thing it
  already did for copies. **Hardware-verified: the move that used to crash the
  console now completes without a hitch.** (Same fix applied to the shell tab's
  `mv` command.)

## 3.3.20

- **Installs wait for the PS5 to be ready — fewer "couldn't be applied" errors.**
  Right after an install the PS5 has a brief recovery moment (the screen-black
  blink); starting the next install during it was getting rejected with a
  transient error, so you'd have to wait and retry by hand. ps5upload now checks
  the console is settled before it installs, and if the PS5 says it's busy it
  waits and retries automatically instead of failing — so back-to-back updates
  and DLC just work. (Shows "Waiting for the PS5 to be ready…" while it waits.)

## 3.3.19

- **"Installed" no longer leaks between consoles.** If you staged the same .pkg
  on more than one PS5 and installed it on just one, the others wrongly showed
  it as already installed (Reinstall). Each console now tracks its own installs,
  so a package reads as installed only on the console you actually installed it
  on.

## 3.3.18

- **Cancel a single upload without stopping the whole queue.** The item that's
  actively uploading now has a Cancel button. It stops just that transfer (the
  partial upload stays resumable) and the rest of that console's queue keeps
  going — handy when one big item is hogging the line. ("Stop" still halts
  everything as before.)
- **A ready-to-run engine Docker image.** The self-hosted transfer engine is
  now published as an official multi-arch image at
  `ghcr.io/phantomptr/ps5upload-engine` (`:latest` or pin `:<version>`), so you
  can run it on a NAS or home server without building from source. As always:
  the engine has no password — keep it on a trusted LAN, never the internet.
  Thanks to @Twice6804 for the contribution.

## 3.3.17

UI polish pass — tighter on phones and small windows.

- **"More actions" menus never run off the bottom of the screen.** A row's ⋮
  menu now opens upward when it's near the bottom edge and scrolls inside itself
  if it's very long, instead of spilling past the window.
- **No more scrolling the page behind a dialog.** When a pop-up (a file/image
  preview, an upload prompt, any modal) is open, the content behind it stays
  put — especially noticeable on touchscreens.
- **More of the app is ready for translation.** The new "Install from USB /
  external drive" labels are now in the translation catalog, and a check was
  added so future text can't quietly go missing from it.
- Verified the whole app stays clean with no cut-off or off-edge content across
  phone, tablet, and desktop widths.

## 3.3.16

- **You control when USB / external drives are scanned.** The "Install from USB
  / external drive" section has a new **"Automatically scan when this tab
  opens"** checkbox. Leave it on (the default) and it works as before; turn it
  off and nothing is scanned until you click **Scan** — handy when no drive is
  plugged in, or to skip the check each time you open the tab. The Scan button
  is always there for an on-demand look.

## 3.3.15

- **An installed update or DLC now shows "Reinstall."** After you install a
  patch or add-on from the Install Package tab (or via the upload queue), its
  row correctly reads "Installed · Reinstall" instead of still offering
  "Install." Base game, update, and DLC are each tracked on their own — the
  console can only confirm the base game is present, so ps5upload now remembers
  the specific updates and DLC you've installed itself (and remembers across
  restarts).

## 3.3.14

- **Upload progress no longer overshoots the file size.** If an upload's
  connection blipped and resumed, the progress could read past 100% — e.g.
  "36 GiB / 24.6 GiB". The progress now caps at the file size (the upload itself
  was always fine; this was just the counter double-counting resent bytes).

## 3.3.13

Smoother, smarter installs — especially when queueing a game with updates + DLC.

- **Installs now go in the right order: base game → update → DLC.** Queue a game
  with its updates and add-ons and they install base-first, so an update or DLC
  never tries to install before the game it belongs to (which wasted the upload
  and space). Items within the same kind keep the order you added them.
- **A heads-up before an install that won't fit.** ps5upload now checks free
  space up-front and, if a package is clearly too big for what's left, tells you
  to free up space *before* you wait through a doomed install (estimate-based —
  the real installed size can vary a little).
- **No more spurious "Delete failed" after a successful install.** The staged
  package is now removed with a brief wait + retry (the PS5 can hold the file
  for a moment right after installing), and if cleanup still can't happen it's
  left quietly for "Clear finished" instead of throwing an error at you.
- **Queues of small updates/DLC no longer stall on FW 12.** After each install
  the app waits for the console to settle (the brief "screen goes black" blip on
  FW 12) before starting the next item's upload.

## 3.3.12

- **Download a PS5 file or folder straight to a `.zip`.** In the File System
  browser, each entry now has a "Download as ZIP" button next to Download. It
  streams the file(s) from the PS5 and zips them on the fly — no temporary copy,
  no waiting for a separate compress step. Great for grabbing a save folder, a
  homebrew folder, or a single big file as one tidy archive.

## 3.3.11

Installs you can watch from anywhere, plus a few handy touches.

- **Installs now show in the activity bar at the bottom, with a live %.** Start
  an install and it appears in the bottom activity strip just like uploads and
  downloads do — so you can browse the rest of the app and still see what's
  progressing and how far along it is.
- **A toast pops on the PS5 itself when an install finishes** (in addition to
  the in-app notification), so you get the "done" confirmation on the console
  screen even when the app isn't in front of you.
- **Drag a payload file onto the Send file screen** to fill in its path — no
  need to click Choose every time.
- **The File System returns to /data when a folder no longer exists.** Land on a
  remembered path that's since been deleted (or an unplugged drive) and it now
  drops you back to /data with a note, instead of a stuck error.

## 3.3.10

Smoother installs and a few UI fixes.

- **Installs no longer cry failure while the PS5 is still installing.** On newer
  firmware the PS5 registers a game and then downloads/extracts it in the
  background (its own "Downloading…" tile). ps5upload used to give up after two
  minutes and show a scary "nothing was installed" error even though the install
  was fine. It now waits much longer for the console to finish, the message
  (if it ever does time out) explains the background install instead of alarming
  you, and you get a notification when a title finishes and is ready to play.
- **The Install Package screen no longer flashes "Install" on every package**
  for a split second when you open it — it remembers which titles are installed.
- **Fixed the Play button on disc-image titles** being squeezed and clipped to
  "Pla" on wide windows.

## 3.3.9

A clearer, more helpful "Install from USB / external drive" section.

- **The USB / external drive section is redesigned.** It used to hide itself
  whenever a scan found nothing — so it "popped in" only after results arrived,
  and when a drive was empty the whole thing (Refresh button included)
  disappeared, leaving no way to look again. It's now always present with clear
  **Scanning…**, **nothing found**, and **list** states, a refresh that's always
  available, and a short explanation of what it does (it copies the package onto
  the console first — your drive's copy is left untouched — then installs it).
- **External packages now show real details.** Each one is read on demand for
  its cover art, real game title, version (e.g. `v01.02`), and an Update/DLC
  badge — so two packages for the same game (a base and its update) are finally
  distinguishable instead of both just showing a code. The list still appears
  instantly; the details fill in as it reads each package. (PS5-native packages
  that can't be read keep their filename.)
- **Your uploaded packages show their version too.** The package version (and
  whether it's a base game, update, or DLC) now appears on packages already in
  your library, read straight from the package on the console — so it shows even
  for packages you added before this update, with no need to re-upload them.
- **PS4 game updates now install.** Applying a game's update (its patch) used
  to fail on some firmware with a confusing "PKG header — corrupt or wrongly
  named" — the update shares the base game's ID, and the usual install path
  couldn't apply it. ps5upload now routes updates through the PS5's own update
  installer, which applies the update on top of your game **without touching the
  base** (hardware-confirmed: a Jak X update applied with the 3.8 GB base game
  fully intact). If an update still can't apply — usually because it doesn't
  match your installed version — you get a clear message instead of a scary one,
  and your base game is never at risk.
- **Installing some USB / external packages no longer fails to register.**
  Packages whose name already includes the game's ID were staged under the wrong
  filename and rejected by the PS5; ps5upload now reads the real ID from the
  package first and stages it correctly.

## 3.3.8

Tell a game's updates apart at a glance — and stop an update from looking
"installed" when it isn't.

- **An update/DLC no longer shows "Installed · Reinstall" just because the base
  game is installed.** A PS4 update shares the base game's title id, so once the
  base was on the console its never-installed update inherited the "installed"
  badge and a "Reinstall" button. Add-ons now always read as installable —
  only the base game shows as installed (its install state is the one the PS5
  can actually confirm).
- **Each package now shows its version and original filename.** Updates share a
  ContentID *and* a title, so they used to look identical apart from the
  "update" badge. The library now shows the real package version (e.g. `v01.04`,
  read straight from the package) plus the filename you uploaded — so you can
  tell `[v01.00]` from `[v01.04]` at a glance. (Newer uploads carry this; an
  already-staged package shows it again once re-uploaded.)

## 3.3.7

The 3.3.6 data-loss fix now actually covers PS4 game updates — plus clearer
messaging when an install fails.

- **Installing a PS4 game's update (patch) can no longer delete the base game.**
  3.3.6 added this protection, but it relied on the update being labelled as one
  in a way the install couldn't always see — so a PS4 patch still looked like a
  full game, reinstalled the shared ID, and **wiped the installed base**
  (hardware-confirmed on two consoles: a Jak X patch deleted its 3.8 GB base).
  The app now reads the real "update vs. full game" flag **straight from the
  package on the console** at install time, so an update is recognised no matter
  how it reached the PS5 (uploaded, copied from USB, or picked from the file
  browser) — while a normal full-game re-install still works as before. Verified
  on real hardware, internal *and* extended storage: the base game stays put and
  an update that can't apply on top simply fails harmlessly.
- **Clearer guidance when an install fails or stalls.** A failed install no
  longer blames free space, tells you the empty tile it left behind is safe to
  delete, and points to the PS5's own Package Installer for stubborn packages.
  An "out of space" error from the PS5 now notes it can mean fragmented storage
  even when space is free (rebuild the database from Safe Mode).
- **The Library no longer flickers.** When nothing was running, the "Running
  apps" panel flashed in and out every few seconds as it refreshed; it now stays
  hidden until there's actually something to show.
- **The Avatar changer shows the selected user's current avatar.** The picture
  box now loads the chosen user's existing avatar by default (instead of a blank
  placeholder), so you can see what's there before replacing it. (Picking
  different users was already supported.)
- **Screenshots show thumbnails.** Each row now shows a small preview of the
  shot instead of a generic icon. Previews decode lazily as you scroll (PS5
  screenshots are HDR JPEG XR, so this is desktop-only — same as Convert/Preview)
  and are cached so each decodes once.
- **Run the engine separately / point the app at a remote engine.** You can now
  host the transfer engine elsewhere (including a tiny Docker image) and set its
  URL in Settings; the app talks to it instead of the bundled one. Game/app
  cover art now loads from a remote engine too. Thanks @Twice6804. *(Security:
  the engine's API has no password — only use the "allow extra IP" option on a
  trusted home network, never expose the engine to the internet.)*

## 3.3.6

A data-loss fix: installing a game's update can no longer delete the game.

- **Installing an update (patch) can never overwrite or delete your base game.**
  A game's update shares the same ID as the game itself, so the installer could
  end up *re-installing that ID* — wiping the installed game instead of patching
  it (hardware-confirmed: a 26 GB game was deleted by installing its update). An
  update now installs **only** via the safe path that applies it on top; if that
  can't apply it, the update **fails harmlessly and your game stays completely
  intact** — never replaced or removed. Base games and DLC are unaffected.
  *(If an update won't install through the app on your firmware, install it from
  the PS5's own Package Installer — your game is safe either way.)*
- **Installed Apps cards line up evenly.** Tiles with a longer two-line name no
  longer knocked their neighbours out of alignment.

## 3.3.5

USB install fixes — no more stuck "downloading" tile, and a copy that survives a flaky connection.

- **Installing a big game from USB no longer leaves a broken "Downloading…"
  tile.** 3.3.4 tried to install straight off the USB drive, which made the PS5
  register the game as a download it then streamed off USB at a crawl (a 25 GB
  game showed *"Downloading… 50 hours left"* and left an undeletable tile eating
  space). Installs now always copy to internal storage first and never trigger
  that. *(If you have a stuck Bloodborne/other tile from 3.3.4: delete it from
  the PS5 to reclaim the space — your PKG on the USB drive is untouched.)*
- **The USB→internal copy survives connection drops.** A 25 GB copy used to die
  the instant the PS5 connection blipped — even though the console was still
  copying fine. The copy is now tracked by how much data has actually landed, so
  a dropped connection (or Wi-Fi hiccup) no longer aborts a healthy copy, and a
  **live percentage** shows throughout. *(For very large games, uploading from a
  PC is still the most reliable path — that transfer is fully resumable.)*

## 3.3.4

Install verification + extended-storage fixes.

- **Installs to an extended / M.2 SSD are recognized correctly.** If your PS5
  installs games to an extended drive (not internal storage), the app used to
  report the install as *failed* — even though the game installed perfectly and
  plays — because it only looked for the game in internal storage. It now
  confirms an install by the actual data written to **any** drive, so
  extended-storage installs are no longer wrongly flagged as failures. (If you
  hit this before: the game was fine all along — just launch it.)
- **A "hollow" install still can't masquerade as success.** The app confirms a
  title's content actually landed before reporting success, and tells you
  honestly if it didn't — now measured by what was really written, so it's
  accurate on every drive *and* still catches a genuinely empty "dead tile."
- **Firmware-aware installs.** On newer firmware (11.xx/12.xx) the installer runs
  under the correct system authority so content lands properly; on FW 9.60 and
  below the proven path is unchanged.
- **Big games install from USB without the slow copy.** Installing a PKG from a
  USB drive used to copy the entire file to internal storage first — a single
  blocking step that, for a 25 GB game, could run for hours and then fail. The
  app now installs **directly from the USB path** when it can, falling back to a
  copy only if needed, with a live install **percentage** throughout.

## 3.3.3

A big-install data-loss fix, plus the in-app updater.

- **Large PKGs (25 GB, 100 GB, 200 GB+) install reliably now.** The tool used to
  decide an install was "done" after a fixed ~100-second timer, then delete the
  uploaded PKG — but Sony's installer reads that PKG for the *entire* install,
  which for a big game takes many minutes. So a 25 GB game would upload, get
  deleted mid-install, and leave you with no game and no PKG (the reported
  Bloodborne case on FW 12.20). The tool now **watches the install actually
  finish** instead of guessing: it tracks the title landing on the console and
  the bytes writing to disk, with no size limit, and only deletes the staged PKG
  once the install is genuinely complete. A live install **percentage** shows
  while a big title installs in the background.
- **Stalled installs keep your PKG.** If an install stops making progress before
  it finishes, the tool now says so and **keeps the PKG on the PS5** so you can
  retry — it never deletes a package for an install that didn't complete.
- **In-app update works on Android (and everywhere).** "Download update" used to
  fail on Android (it tried to launch a desktop-style opener); it now opens the
  release via the proper system handler on every platform, with OS/arch detected
  automatically.
- **Processes screen won't offer to kill the tool itself.** The helper's own
  process is now marked and its Kill/Restart actions disabled — no more
  confusing "Operation not permitted" when trying to kill it.

## 3.3.2

A data-loss fix.

- **"Auto Delete after installation" is now actually respected.** With it OFF,
  an uploaded PKG was still being deleted after install — because the engine
  always cleaned up the staged file regardless of the setting. It now keeps the
  PKG when you ask it to. The same fix stops the File System → Install action
  from deleting a PKG you point it at in place.
- **Better install logging.** Bug reports now capture your Auto Install / Auto
  Delete settings and log the exact install/delete decision for each PKG, so
  issues like this are diagnosable without a repro.

## 3.3.1

A polish + fixes release.

- **Hardware temperatures now show °F as well as °C** (e.g. `62°C / 144°F`).
- **Bigger checkboxes.** Checkboxes everywhere (Settings included) were tiny;
  they're now comfortably sized and accent-coloured, and larger still on touch.
- **File System drive list is consistent.** `/data` used to look dimmer than
  your USB/external drives; now every drive reads equally clearly, with just the
  border + icon marking which is active/external/internal.
- **Quieter PS5 kernel log.** The Hardware screen used to query `hw.physmem`,
  which the PS5 rejects and logs as an error on every read. It now uses only
  approved sources for the same RAM figure — no more log spam.
- Fixed a handful of UI strings that weren't translatable.

## 3.3.0

A big feature release.

- **Process manager (new Processes tab).** A live task-manager for your PS5:
  see every running process with its memory and thread count, **Kill** anything,
  or **Restart** a game (closes + relaunches it). User payloads and games show by
  default; a toggle reveals system processes, and killing a system or game
  process asks first. Hardware-verified.
- **Quick bring-up.** One tap on the Connection screen runs your bring-up
  payloads (kernel R/W, SMP), sends the helper, and waits until the PS5 is ready
  — instead of sending each one by hand every boot. Configure the chain in
  Payloads → Playlists.
- **Auto-loader.** Pick a playlist that runs by itself whenever a PS5's helper
  becomes ready (after first-time setup or a reconnect).
- **Drag-and-drop payloads into a playlist.** Drag one or more payloads onto the
  Playlists panel to build a playlist in one gesture (or "From files…").
- **Unified file/folder picker.** The Upload screen's two buttons are now one
  **Browse** menu, and drag-drop auto-detects file vs folder.
- **Game art on the upload queue.** Queue rows now show the game's cover, name,
  and PS4/PS5 badge so you can tell what's what at a glance.
- **Faster Library.** Big libraries no longer lag on search and refresh —
  rows are memoized, the list reconciles in place, search is debounced, and
  thumbnails load as you scroll.
- Plus a sweep of bug, logging, performance, and cross-platform fixes from a
  multi-perspective review (kill/playlist failures now leave a trace in bug
  reports, drag-drop hit-testing, process-poll throttling, and more).

## 3.2.9

- **Shutdown now fully powers off the PS5.** The Shutdown button was putting the
  console into rest mode instead of turning it off, because the API it used
  respects the system's rest-mode setting. It now does a true power-off (use the
  separate **Rest mode** button if you want standby). Hardware-verified.

## 3.2.8

- **More large-Text-size layout fixes on the Payloads screen.** 3.2.6 fixed the
  send form at the top; this fixes the rest. The payload catalog cards no
  longer crush a payload's name to one letter per line, and playlist steps keep
  the payload path visible instead of hiding it behind the controls. Verified
  across a range of screen sizes and text scales.

## 3.2.7

- **Download files from mounted disc images.** Browsing a ShadowMount+ game
  under `/mnt/shadowmnt` worked, but downloading a file from it (e.g.
  `eboot.bin`) failed with "path not allowed". You can now read/download files
  from mounted disc images.
- **Preview SDR screenshots.** Consoles that save screenshots as `.jpg` (rather
  than HDR `.jxr`) hit a "not a JPEG XR file" error on Preview. `.jpg`/`.png`
  screenshots now preview and save directly; only HDR `.jxr` shots are
  converted.

## 3.2.6

- **Properly fixed the Payloads "Send file" screen at large Text sizes.** The
  previous attempt only fixed part of it — on some tablets (especially with a
  bigger Text-size setting) the form still collapsed and the labels wrapped one
  letter per line. The whole screen now reflows correctly at any text size and
  window width. Verified across a range of phone, tablet, and desktop sizes.

## 3.2.5

A stability + bug-fix release from a round of user reports.

**The helper is much better behaved.**

- It no longer risks interfering with your *other* homebrew. A safety bug
  could, after a reboot, target an unrelated tool you'd autoloaded (a cheat
  loader, nanoDNS) when clearing a stale instance — it now only ever touches
  an instance from the current boot session.
- "Helper keeps dropping randomly" is fixed: the app no longer flips to
  "Helper isn't running" on a single missed status check, and the helper
  itself survives transient network hiccups instead of exiting.
- Spurious "Delete failed" errors after installing a package (when
  auto-delete is on) are gone — a file that's already gone or still briefly
  in use is no longer treated as a hard error.

**UI fixes.**

- Deleting a PS5 in Manage PS5s now shows the confirmation dialog on top
  instead of just dimming the background.
- Larger Text-size settings no longer break the Payloads send screen
  layout.
- The Library no longer flickers a wall of placeholder rows during a scan.
- Installed Apps gained an **Open folder** button (for homebrew/disc titles)
  that jumps to the app's folder in the File System browser.

**Payloads.**

- Added **CheatRunner** to the catalog.
- Added a **search box** to the payload catalog.
- A payload source that's temporarily unreachable now shows a quiet note
  instead of a loud error, so it no longer looks broken or removed.

## 3.2.4

A big polish release built from real-user feedback and a full UI/UX pass.

**Fewer reasons to restart your PS5.** If the helper gets stuck, the app now
detects and force-clears the previous instance on its own before sending the
new one — so you usually don't have to reboot the console or kill it by hand
anymore. Verified on FW 5.10 and 9.60.

**Packages & USB.**

- Install a `.pkg` straight from the **File System** browser — right where the
  file sits, no detour through the scan.
- PS4 packages now show up reliably with the correct PS4/PS5 badge, and
  scanning USB/external drives for packages is much faster.
- The "copying to your PS5" notice now explains it's a temporary stage that's
  removed after install, so it won't fill up your SSD.

**Save data & screens.**

- Save data shows the **game's name** next to its ID (e.g. "Saros
  (PPSA07631)"), and missing save thumbnails now fall back to cover art.
- Unplugging a USB drive in the File System browser drops you back to `/data`
  instead of throwing an error.
- Installed Apps no longer flashes a "needs ShadowMount+" warning on load, and
  Play is clearly disabled (not just failing) for disc games that need it.

**A clearer, more consistent app.**

- **Payloads** moved next to **Connection** in the sidebar — sending the helper
  is a setup step, so it now lives with "get started".
- Added an **automatic update check** (on by default) that notifies you when a
  new version is out.
- Tidier loading states, consistent modals, clearer labels and terminology, a
  redesigned bottom status bar, and accessibility improvements throughout — in
  all 18 languages.

## 3.2.3

- **Clearer status bar.** The strip along the bottom used to cram five
  things together (`engine | Fat | v3.2.0 | PS5 | FW 5.10`), which was hard
  to read. It now shows just the two things that matter at a glance — the
  **Engine** and your **PS5** (with its firmware) — neatly separated. The
  console name dims when it's not connected, and the helper version and
  kernel details are tucked into the tooltip when you hover.

## 3.2.2

- **New look, and a new theme.** The two main themes are now **PS5 Dark** and
  **PS5 Light** — coloured after the console's own black- and white-plastic
  panels with the PlayStation-blue accent. And there's a brand-new **Rose**
  theme: warm, bright, and soft, built around a bold rose accent. Pick any of
  them (plus OLED) in **Settings → Appearance**.
- **Tidier releases.** The engine now carries the same version number as the
  app, and each release also ships the engine binary on its own for every
  platform.

## 3.2.1

- **Save Data now shows game cover art.** The save thumbnails were trying to
  read each save's own icon, which lives inside a sealed container and always
  failed — so every save showed a plain icon and the log filled with warnings.
  They now use the game's cover, which actually displays.
- **No more harmless-but-noisy errors in the log.** Opening Install Package
  logged a string of `502` errors while checking for update/DLC folders that
  didn't exist yet. The check is now done without those false errors.

## 3.2.0

- **Install games straight from a USB or external drive.** Plug a drive with
  `.pkg` files into the PS5 and install them right from the app — no uploading
  from your computer first. A new **External Packages** section finds them
  automatically. (The app copies the package onto the console before installing,
  because the PS5's installer can't read a USB drive directly.)
- **PS4 / PS5 badges on every package**, so you can tell at a glance which
  console a `.pkg` is for.
- **Installs are honest about whether they actually worked.** The app now
  confirms the game really landed on the console before saying "installed" — and
  reworked which install method it uses under the hood, so packages that used to
  quietly fail now install correctly. (Verified end-to-end on real hardware
  across multiple firmwares.)
- **Base games and their updates no longer clash.** A game and its update share
  the same ID; the app keeps them apart so one never overwrites the other, and
  warns you if you try to install an update before its base game is on the
  console.
- **A friendlier, more visual interface.** Preview a screenshot before
  downloading it, search inside a single game instead of the whole console, see
  all your drives at the top of the File System tab, get a heads-up banner when a
  new version is out, and reach quick actions (Open folder, Copy details) from a
  menu on each package. Game artwork shows up in more places.
- **Adjust the text size.** If the app renders too large (common on some Android
  phones with a big display-size setting), Settings now has a Text size control
  that resizes the whole interface.
- **Now officially covers firmware up to 12.70.**

## 3.1.6

- **Renaming a profile sticks now.** Renaming a console user updated the name
  everywhere except the PS5 home screen, which kept showing the old name after a
  reboot — even though the console still said the new name was "already taken."
  The rename now also updates the home-screen display name so the two match, and
  your avatar is left untouched. (Verified end-to-end on a real console.)
- **No more shutdown moving a game from an external SSD to internal.** A
  cross-volume move falls back to a local copy, and the faster copy path added
  in 3.1.4 could flood the kernel with un-flushed writes during a multi-GB game
  and panic the console. The copy now flushes on a fixed cadence so that backlog
  can't build up. (Stress-tested with a sustained multi-GB copy on real
  hardware.)
- **Package installs stop claiming success when they didn't.** On FW 12.x an
  install could be accepted and then fail in the background, leaving a
  "corrupted" tile while the app showed "Installed." The app now waits for the
  install to actually finish and surfaces a real error — pointing you to the
  PS5's own Package Installer — instead of a false success. The Cancel button
  can no longer interrupt a real install mid-way either.
- **Android: bug reports and exports save again.** Saving a bug report, crash
  bundle, settings / search / stats / log export, or save-data backup failed on
  Android ("No such file or directory"). They now land in your Downloads folder,
  each with its own filename.
- **A pile of reliability and UI fixes.** Switching consoles no longer leaves
  stale info on the Profile, Hardware, Screenshots, or Upload screens; failed
  exports now tell you instead of silently doing nothing; the USB autoloader no
  longer gets stuck after a failed scan; the command palette scrolls to keep the
  selected item in view; `.rar` uploads land in a correctly named folder; the
  engine re-extracts itself if its file goes missing; and the settings backup
  now captures every preference (and stops losing your play-time on restore).
  Plus internal fixes to large uploads, the transfer engine, and broader
  translation coverage.

---

## 3.1.5

- **Stop a running upload, for real.** The Stop button on the Activity page now
  actually halts the transfer on the spot — before, it only stopped *showing*
  the upload while the PS5 kept receiving it in the background. Works for both
  one-off uploads and queued ones; whatever already landed stays on the PS5, so
  you can resume later if you want. (Verified on a real console mid-transfer.)

---

## 3.1.4

- **Game details open on Android now.** Tapping a game's **Details** in the
  Library did nothing on phones — the detail popup was being positioned to a
  scrolled area instead of the screen, so it opened off-screen. It now opens
  centered, every time.
- Internal: green CI again (code formatting, translation coverage, and the
  RAR test fixtures) — no user-facing change.

---

## 3.1.3

- **Each PS5 keeps its own upload, even when you switch.** Pick a file and set
  up an upload for one console, hop to another console in the top tabs, then
  hop back — your picked file, password, and options are right where you left
  them. The cut/copy clipboard and your place in the File System are remembered
  per console too, so switching never loses what you were doing.
- **No more accidental reloads.** Right-clicking no longer pops the WebView's
  Back / Reload / Inspect menu (which could restart the app mid-upload and make
  it look like everything stopped), and the reload shortcuts are blocked in the
  packaged app. Right-click still works inside text fields for copy/paste.

---

## 3.1.2

- **Windows packaging fixed.** The new `.rar` support pulled in a library that
  didn't link cleanly on Windows, which broke the 3.1.0 / 3.1.1 Windows builds
  (so those never shipped). Fixed — this release packages on every platform
  again, and includes everything from 3.1.0 and 3.1.1 below.

---

## 3.1.1

Fixes and polish from your feedback.

- **Community payloads download again.** Fixed the download for NP Fake
  Sign-in and the other earthonion payloads (their host moved), and **added
  Ghostpad** (virtual controller / input redirection) to the payload list.
- **Library details open on your phone.** On Android the game row's
  Play / Details / ⋯ buttons could be pushed off the edge of the screen and
  were untappable — the row now wraps so every action is reachable.
- **A clearer Activity log.** Clearing history no longer removes uploads that
  are still running; you can **delete individual entries**; each row has a
  **View** button that shows the full details; and an upload that hasn't
  started moving bytes now says **"Preparing…"** (compressed `.rar`/`.7z`
  archives are extracted on your PC first, so there's a wait before the speed
  appears) instead of a confusing "Uploading…" with no progress.
- **Upload button tidy-up.** The button just says **Upload** again; which PS5
  you're sending to is shown as a small chip next to it, so a long console
  name no longer stretches the button.
- **Profile changes tell you to reboot.** After changing a console avatar or a
  local username, a note reminds you the change only shows on the PS5 after a
  restart.

---

## 3.1.0

More formats, faster big uploads, and packages that install themselves.

- **Upload `.7z` and `.rar` archives, not just `.zip`.** Pick a compressed
  game dump and it's decompressed on your PC and streamed in — it lands
  already extracted on the PS5. RAR also handles **multi-part sets** (just
  pick the first part — the rest are found automatically) and
  **password-protected** archives. (RAR is desktop-only; Android does `.zip`
  and `.7z`.)
- **Packages install themselves — in your queue.** Add a `.pkg` on the Upload
  tab and it uploads, installs, and (optionally) deletes the staged copy as
  one step, right alongside your folders, images, and archives. Add it to the
  queue and it ends up playable — no separate trip to the Install Package tab
  (which is still there as a package manager).
- **Big uploads stay fast the whole way.** Fixed a slowdown where a large
  single file — like a 150 GB disk image — would crawl to a few KB/s partway
  through and only recover if you restarted. It now holds full speed from
  start to finish.
- **Every PS5 keeps its own everything.** Switch consoles and the library,
  uploads, saves, and installed-apps lists all switch with you — no leftover
  data from the other console, and no risk of a Restore or Uninstall landing
  on the wrong PS5 mid-switch.
- **Profile pictures + rename local users.** Set a console avatar and rename
  offline accounts right from the Profile screen.
- **Text fits everywhere.** Fixed text wrapping one letter per line in tight
  or large-font layouts (the Register overflow menu and others) — on every OS.
- **Steadier under the hood.** Fixed a payload crash during profile reads and
  tightened a few rough edges.

---

## 3.0.0

The big redesign. Same tool, sharper look, fewer steps, fewer surprises.

- **A fresh look across the whole app.** Deeper, richer dark theme with real
  depth and a more vivid PlayStation blue; refreshed light and OLED themes;
  smooth animations on dialogs, menus, and page changes (and the four
  PlayStation shapes as the new loading mark). Every button and field now
  shows a visible focus ring for keyboard users, and motion respects your
  system's reduced-motion setting.
- **Keep your PS5 awake — your choice.** Settings → Upload now has a
  three-way "Keep the PS5 awake" option: **Off**, **During transfers**
  (default, protects long uploads from rest mode), or **Always while
  connected** — your PS5 never auto-enters rest mode while the app is open.
  Putting the console to rest manually always still works. A small ⚡ in the
  status bar shows when always-on is active. Verified on real consoles.
- **Games go straight to your home screen.** Upload a game folder and it's
  registered on the PS5 automatically when the transfer finishes (works from
  the queue too) — no more hunting for "Register" in the Library. You can
  turn this off per upload, and the menu is now called **"Add to home
  screen"** so it says what it does.
- **No more dead ends.** Every screen now tells you exactly what's wrong and
  how to fix it — no console set up yet, console offline, helper not
  running, or the engine not responding — with a button that takes you
  there. New installs land directly on the Connection screen.
- **Errors can't slip past you anymore.** When a delete, move, mount, rename
  or download fails, the error now also lands in the notification inbox —
  navigating away no longer makes it vanish.
- **Quality of life.** Loading screens show smooth placeholders instead of
  blank space; huge game libraries render instantly ("Show all" expands the
  rest); scheduled power-ticks now always target the console you created
  them for; Dashboard moved next to Connection where you'd look for it.
- **Fully translated.** Every string in the app is now translated in all
  18 languages — no English fallbacks left anywhere.

---

## 2.30.0

- **Running several PS5s hard at once won't crash a console.** When work
  overlapped on one console — reading its live temperature while a package was
  installing, or registering a game on one PS5 while another was mid-install —
  the helper's low-level kernel operations could collide and, in the worst
  case, black-screen and restart the console. Those operations are now
  serialized internally, so heavy concurrent use across consoles stays stable.
  Verified on real hardware (PS5 and PS5 Pro) under a thousand-plus
  concurrent operations.
- **One busy console no longer freezes the app for the others.** A slow or
  very large upload (especially from a network drive) used to be able to stall
  the desktop engine for *every* connected console at once. Each console's
  work is now handled independently, so a busy PS5 keeps to itself.
- **The Upload screen always shows the right console.** Switching tabs mid-
  upload now correctly shows each console's own progress, and the "stay awake"
  and folder-comparison helpers follow the console you're actually uploading
  to. Switching consoles also clears the previous console's game list
  immediately, so an action can never land on the wrong PS5.

---

## 2.29.1

- **Connecting two (or more) PS5s at once is stable again.** A status-checking
  bug introduced in 2.29.0 could flood the consoles with rapid back-to-back
  reconnect checks, which knocked the second console offline a few seconds
  after it connected. The app now checks each console at a steady pace, so
  every PS5 stays connected.
- **Recover a crash log after the helper drops.** In the bug report, when the
  helper is disconnected you can now reconnect it in one tap to grab the PS5
  kernel log — it survives the helper crash, so you can still capture what went
  wrong (just don't reboot the console first, which clears it).

---

## 2.29.0

- **Run multiple PS5s at the same time.** When you have more than one console,
  a tab strip appears at the top — one tab per PS5, each with its own live
  status. Switch between them freely; every console keeps its own uploads and
  package installs running in parallel in the background. Installing on one
  console no longer makes the others wait — start work on each independently.
- **Big uploads are reliable again.** Fixed a crash that could drop the
  connection partway through very large uploads (you'd have had to re-send the
  helper). On top of that, if a transfer ever drops, the app now automatically
  re-deploys the helper and resumes from where it left off instead of giving up.

---

## 2.28.3

- **The app fits your phone screen now.** Pages that used to run off the right
  edge on Android (Settings and others) always fit the screen width — only
  vertical scrolling, the way it should be. This holds in every language,
  including the longer ones.
- **Easier to tap.** Buttons and controls are now finger-sized (44px) on phones
  and tablets, while desktop keeps its compact layout.

---

## 2.28.2

- Docs only: added a troubleshooting entry for the Hardware screen dropping
  the connection (the actual fix shipped in 2.28.1) with the recovery steps.
  No app changes from 2.28.1.

---

## 2.28.1

- **Fixes a crash that could drop the PS5 connection when opening the Hardware
  screen.** On some console/loader combinations a single misbehaving hardware
  reading could take the whole helper down (you'd see "connection refused" and
  have to re-send the payload). Now a reading that misbehaves on a given
  firmware just shows as "unavailable" for that one field instead of dropping
  the connection — and the helper logs exactly which reading misbehaved so
  the cause is easy to pin down.
- Built against the latest PS5 payload SDK.

---

## 2.28.0

- **Fixes games that install but won't start on newer firmware.** Installing a
  package now always prefers the methods that produce a *launchable* game and
  only falls back to the riskier last-resort method when everything else
  fails. If it ever has to use that fallback, the app clearly warns you — and
  points you to the PS5's own Package Installer — instead of showing a
  misleading "Installed." This targets the "can't start the game or app" error
  some people hit on recent firmware.
- **Smoother upload speed readout.** Speed and ETA now update continuously as
  data goes out instead of jumping once per chunk, so they no longer sawtooth
  on Wi-Fi or slower links.
- Plus better firmware diagnostics and more install-path test coverage.

---

## 2.27.1

- Routine dependency updates (frontend libraries and a networking crate). No
  user-facing changes — just keeping things current and secure.

---

## 2.27.0

- **Report a bug without leaving the app.** A new **Bug Report** page (under
  Diagnostics) lets you describe what happened, attach screenshots, and bundle
  the app's logs plus a snapshot of your PS5 into a single `.zip` to post on
  Discord — so issues come with enough detail to actually fix. Your PS5's IP and
  serial are stripped by default.
- **Capture screenshots in one click.** A camera button in the status bar grabs
  whatever screen you're on and saves it; on the Bug Report page you pick which
  captures to include. Works on every platform.
- **Much better logging.** The app now keeps a detailed log on disk (with an
  adjustable detail level) that survives a crash, and it captures engine and
  helper errors and crashes — so a bug report contains what actually went wrong
  instead of a blank. You choose how much of the recent log to package.
- **The helper no longer leaves a stuck copy behind.** Resending the helper
  after it crashed could spawn a second copy that couldn't be removed; it now
  cleans up the old one on startup. (If one is ever truly stuck, a quick PS5
  reboot clears it.)
- Plus connection-stability fixes for the Hardware screen and assorted polish.

---

## 2.26.1

- **Turn PS5 screenshots into normal pictures.** The PS5 saves screenshots as
  HDR `.jxr` files that most photo viewers and browsers can't open. The
  Screenshots screen now has a **Convert** button on each shot that turns it into
  a regular `.png` you can open and share anywhere — no extra apps or extensions
  needed. (Desktop app.)
- **Fan speed in the Hardware screen.** "Read sensors" now also shows the
  console's current fan duty, next to temperatures and CPU clock.
- **Reading sensors is safe on every console.** The one sensor that could freeze
  the helper on some firmware (power draw) is no longer read, so live readings
  can never knock the connection offline — on any PS5 model or firmware.
- Screenshots that used to appear twice (the full-size shot and its thumbnail)
  now show as a single row.
- Build and packaging fixes so the app keeps building cleanly on Windows, macOS,
  and Linux.

---

## 2.25.5

- **System → Hardware no longer drops the connection.** On some consoles,
  opening the Hardware screen (or the dashboard's live readouts) could break the
  connection to the helper and force you to send it again. Live temperatures and
  CPU clock are now read in a way that's safe on every firmware, so the
  connection stays put. (Power draw now shows as "unavailable" on firmware where
  reading it isn't safe — a deliberate trade so it can never knock the helper
  offline.)
- **File search can't run the console out of memory.** Indexing a very large
  drive is now capped, so a big game library won't exhaust the helper's memory;
  the results just show as partial when the limit is hit.
- Hardened the helper against malformed and out-of-range values so it stays
  stable under unusual conditions.

---

## 2.25.4

- **Plays nice with ShadowMount+.** If you run ShadowMount+, ps5upload now hands
  games off to it instead of doing its own thing and clashing. Uploading or
  registering a game adds it to ShadowMount+'s install list and lets SMP do the
  mounting + registering — so trophies, disc images, and nested PFS all work,
  and the two tools stop fighting over the same title. Falls back to ps5upload's
  own mount/register when ShadowMount+ isn't running.
- **nanoDNS support.** Added the nanoDNS payload — a tiny on-console DNS server
  that blocks PlayStation Network / update domains (and can redirect any domain)
  — to the Payloads list, plus a new **nanoDNS** screen to edit its config and a
  guide for pointing your PS5's DNS at it.
- **More disc-image formats.** You can now upload `.ffpfs` and `.ffpfsc` (PFS and
  compressed/nested PFS) images, alongside the existing `.exfat` and `.ffpkg`.
- Refreshed the payload info for ShadowMount+ and kstuff-lite (firmware 12.xx),
  and fixed a couple of small Installed Apps glitches.

---

## 2.25.3

- **A much better Installed Apps screen.** Every game now has a **Play** button
  to launch it straight from the app. Titles are grouped by what they are —
  installed games & apps, disc images, folder homebrew, and system — and each is
  tagged **PS4** or **PS5**. The screen also warns you when **kstuff** isn't
  active (so you know games won't launch) and when a disc image needs
  **ShadowMount+**, with a one-tap button to send it to the console.

---

## 2.25.2

- **Installed packages actually launch now.** Installing a `.pkg` from the
  Install Package page registered the game's icon but never laid down its
  actual content — so the tile appeared on the PS5 but launching it failed with
  "can't start the game or app." Installs now go through the path that installs
  the full game content (the same approach etaHEN uses), so the game launches.

---

## 2.25.1

- **Installed games actually launch now.** Some games installed without any
  error but wouldn't start ("can't start the game or app"). They now install
  with their full content and launch normally.
- **Interrupted uploads resume for real.** If a big folder upload drops partway
  through, it keeps everything that already made it across and continues from
  there — instead of re-sending the whole game every time — and it holds onto
  that progress across several interruptions in a row.
- **Manage several PS5s at once.** The upload queue is now grouped by console:
  each PS5 has its own Start and Stop, consoles upload in parallel, and you can
  reorder one console's games while another console is still uploading.
- **Translated into every supported language.**

---

## 2.25.0

- **More reliable uploads by default.** Sending several streams at once could
  crash the PS5 helper mid-upload on some consoles, so uploads now use a single
  stream by default. You can still turn streams up in Settings — with a heads-up
  that it's less stable — but the single-stream path is the rock-solid one.
- **Uploads recover on their own.** If a transfer drops mid-upload — most often
  because the helper crashed — the app now re-sends the helper and picks up
  exactly where it left off, retrying a few times before giving up. Real
  problems like the PS5 running out of space still stop right away. On by
  default.
- **Keeps your PS5 awake while uploading.** Long uploads used to die when the
  console slipped into rest mode. The app now keeps the PS5 awake for the
  duration of a transfer. On by default.
- **Finds your PS5 across every network.** "Find PS5s on the network" now scans
  all of your computer's connections at once (Ethernet + Wi-Fi), so it locates
  your console even when it's not on your computer's main network.
- **Reset everything.** A new button under Settings → Data & reset wipes all
  local app data — settings, saved consoles, history, and caches — and starts
  fresh. Nothing on your PS5 is touched.
- **Cleaner, easier-to-read interface.** Bigger text and logo, a tidier layout
  that wastes less space, and friendlier "nothing here yet" screens. Settings is
  reorganized into clear sections, and the upload-speed limit is now a proper
  control there.

---

## 2.24.0

- **Much faster downloads (backup console → PC).** Saving a game to your PC
  used to reconnect for every small chunk; it now keeps one connection open
  and reads ahead, and pulls folders over several connections at once. A big
  single file roughly doubled to about full network speed, and folder backups
  are much quicker. It also resumes from where it left off if the connection
  drops. Nothing new to send to your PS5 — it's all in the app.
- **See which console each upload is for.** Every item in the upload and
  install queues now shows its target console, so a mixed queue isn't a
  guessing game.
- **Upload to several consoles at once (optional).** New setting under
  Settings → Upload to send queued games to different consoles in parallel
  instead of one console at a time. Off by default.
- **Pick a payload version — and downgrade.** The Payloads catalog now lets
  you choose any past release of a payload, not just the latest, and flags
  pre-release builds as possibly unstable. Handy for rolling back when a fresh
  build misbehaves.
- **Adding a game's update no longer clashes with its base.** A base game and
  its update share an ID, which made the app treat an added update as the base
  again. They're now kept separate, with clear "Update" / "DLC" labels.
- **Tidy up the staged-package list.** New "Clear finished" and "Clear all"
  buttons, plus an optional "auto-delete after install."

---

## 2.23.11

- **Uploads no longer abort with a "buffer space" error on Windows.** During a
  fast multi-stream upload, Windows could briefly run out of network buffers
  (`os error 10055`), and the app treated that as fatal — stopping the whole
  transfer partway through. It now waits a moment and retries the connection
  automatically, so a temporary hiccup no longer ends your upload. Engine-only
  fix; no need to re-send the payload to your PS5.

---

## 2.23.10

- **Faster uploads from network drives / NAS.** The app now reads the next chunk
  from your source while the current one is still going out over the network, so
  the connection no longer sits idle waiting on a slow disk read. No change if
  your files are on a fast local drive (there the PS5 or the network is the
  limit) — this specifically helps slow or network sources.
- **More stable uploads of huge multi-file folders.** Removed per-file memory
  churn in the PS5 payload's write path that could fragment the console's memory
  on very large folders — especially now that uploads use several parallel
  streams. (Requires sending the updated payload to your PS5.)

---

## 2.23.9

- **Faster uploads — large folders now send over several connections at once.**
  A single upload stream is limited by the console's per-connection write speed
  (around 40 MB/s on non-Pro PS5s — a single-thread limit, not your network or
  SSD). Uploads now split a folder's files across up to 4 parallel streams,
  which adds up to a much higher total. Measured on wired gigabit: ~1.7× faster
  on a PS5 (fat) and ~1.4× on a PS5 Pro (which was already close to the network
  limit). It turns on automatically and falls back to a single stream on older
  payloads; you can change it under Settings → Upload → Parallel upload streams.
  (Tiny-file folders are limited by the console's filesystem, not bandwidth, so
  they don't speed up — this helps games with real-sized files.)

---

## 2.23.8

- **Uploading from a network drive no longer crashes the helper.** When the
  source folder lives on a network share (SMB/UNC), scanning it can take
  minutes. The app was sometimes running several of those scans at once — a
  background "diff vs PS5" preview on top of your actual upload — which fought
  over the same share and could take the helper down on big games. Now only one
  scan runs at a time, and the preview pauses while a transfer is in progress
  and resumes when it's done.

---

## 2.23.7

- **Queued uploads are more reliable.** Before running a queue, the app now
  makes sure your PS5 is on the matching helper, and it paces jobs so a long
  list no longer crashes the helper partway through.
- **Install and upload now take turns instead of colliding.** Starting an
  install (or adding a .pkg) while something is uploading no longer drops the
  connection — it waits in line and starts automatically when the current
  transfer finishes, and the screen tells you it's waiting (with a Cancel
  option). The transfer also no longer needlessly blips during a package
  install.

---

## 2.23.6

- **No more phantom crash reports during uploads.** A harmless browser-engine
  hiccup that could happen as a screen changed mid-upload was being recorded
  as a crash. It's now ignored, and genuine errors capture more detail to make
  them easier to track down.

---

## 2.23.5

- **Android build restored.** The 2.23.4 window-placement fix didn't compile
  for Android, so that release shipped desktop-only (no APK). The same fixes
  — a centered, on-screen window and a working "Open folder" — are back on
  Android too.
- **Logs: Copy and Download work again.** "Copy" now reliably puts the log on
  your clipboard, and both buttons confirm when they're done.
- **Removed the experimental Date & Time settings** from the Hardware screen.
- **Fewer phantom crash reports.** A harmless internal hiccup is no longer
  recorded as a crash.

---

## 2.23.4

- **Fix: the crash-report "Open folder" and "Clear" buttons (Settings →
  Diagnostics) no longer stay greyed out.** "Open folder" now reliably opens
  the reports folder — and if your OS blocks that (or on Android, where the
  folder is private to the app), it shows you the exact path instead. The
  folder location is now also shown under the report count.

---

## 2.23.3

- **Big uploads are much more stable.** Large game folders (thousands of
  files) no longer crash the on-PS5 helper mid-upload — the app now talks to
  the console one directory scan at a time instead of flooding it. Validated
  on real hardware across folder, `.zip`, and `.exfat` disc-image uploads.
- **Unusual file/folder names work now.** Names containing characters like
  `}`, or very long paths, no longer get the whole upload rejected with a
  cryptic error. (Re-send the payload to your PS5 to pick this up —
  Connection → Send payload.)
- **One-click crash reporting.** If something goes wrong, the app now saves a
  detailed report automatically and gives you a **"Report this crash"**
  button (also in Settings → Diagnostics) that packages everything into a
  `.zip` and opens our Discord so you can post it.
- **Fully translated.** All 18 languages now cover every screen, including
  error and troubleshooting messages (previously English-only).
- Smaller fixes: an `etaHEN/games` upload destination preset, and "Save logs"
  in the Logs tab works again.

---

## 2.22.0

- **Android: the screen now stays on during transfers.** While an upload,
  download, or install is running, your phone or tablet no longer dims or
  sleeps and drops the transfer mid-stream. Settings → Keep Awake also works
  on Android now, to hold the screen on while the app is open. Desktop
  already did this; Android has caught up. Verified on-device (Pixel 9,
  Android 16).

---

## 2.21.3

- **Fix: a playlist step ran off the edge on phones.** In Payloads →
  Playlists, a step's path plus its per-step IP / port / sleep fields and
  buttons were packed into one row that overflowed narrow screens. The
  controls now wrap neatly underneath on small screens; desktop is
  unchanged.

---

## 2.21.2

- **Fix: the Android app still crashed on launch — now fixed for real.** It
  opened, then closed after about a second. The 2.21.1 fix turned out to
  address an unrelated issue; the actual cause was a native crash in the
  startup file-access permission check, which read an Android system
  context that Tauri doesn't set up. It now obtains that context itself.
  Verified working on-device (Pixel 9, Android 16). The app is fully
  self-contained — it runs its own engine on the phone and talks to your
  PS5 over Wi-Fi; it never needs the computer.

---

## 2.21.1

- **Fix: the Android app crashed on launch.** The 2.21.0 build shipped
  modern JavaScript that older Android System WebViews couldn't run, so
  the app opened to the first screen and then closed. Builds now target a
  broadly-compatible JavaScript level, so it launches on those devices.
  (Desktop was unaffected. The Android app is fully self-contained — it
  runs its own engine on-device and talks to your PS5 over Wi-Fi; it
  never needs the computer.)

---

## 2.21.0

- **Install Package is now a package library.** Upload a `.pkg` to your
  PS5 once and it stays there. The screen shows all your uploaded
  packages with cover art and size, and you can **Install**, **Reinstall**,
  or **Delete** any of them in a click — no need to re-upload to install
  again. There's no install-method picker anymore: installs go through the
  DPI daemon, the most reliable path on current firmware.
- **Under-the-hood updates.** Refreshed the desktop and UI toolchain
  (React, Tauri, build tooling) and dependencies to their current releases.

---

## 2.20.2

- **Package install now works on firmware 9.60+.** Installing a `.pkg`
  no longer fails (or knocks the payload offline) on consoles where
  Sony's installer rejects the streamed install. Both **Stream** and
  **Upload & install** complete reliably, and the app falls back from
  Stream to Upload automatically when needed.
- **New: Installed Apps screen.** See everything installed on your PS5
  with cover art, grouped by how it got there — installed from a
  package vs. mounted/registered from a folder or disc image — and
  uninstall any title in a click. Works on desktop and Android.
- **Android: SD cards and USB-OTG drives now show up.** The in-app file
  picker lists removable storage alongside internal storage, so you can
  upload a game straight from a memory card or a plugged-in USB drive.

---

## 2.20.1

- **Android setup is clearer.** The app now proactively explains the
  required All files access permission, rechecks it after returning from
  Android settings, and documents the common Android upload/install issues
  in the FAQ.
- **Engine startup diagnostics are easier to find.** If the local engine
  fails to start, PS5 Upload now records the reason in the app log and
  status tooltip instead of only showing a red engine dot.
- **Release and docs cleanup.** Updated stale release workflow references,
  marked the Android feasibility doc as historical, and tightened ignored
  Android build artifacts.

---

## 2.20.0

- **Android: pick game folders and files from your phone.** "Choose
  folder" and "Choose file" now work on Android — browse your phone's
  storage in an in-app file browser and upload a game folder or a `.zip`
  straight to the PS5, with no copying. PS5 Upload asks once for
  permission to read your files. The same picker fixes file/folder
  selection across the whole app on Android: Library downloads, Install
  Package, Save-data restore, Screenshots, Payloads, and File System.
  (Desktop is unchanged — it keeps using the native file dialogs.)

- **ShadowMount+ (and other zip-packaged payloads) now install.** The
  "Set up your PS5" one-click chain and the payload catalogue failed on
  ShadowMount+ with "downloaded asset is not an ELF" — newer ShadowMount+
  releases ship the payload inside a `.zip` instead of as a bare `.elf`.
  PS5 Upload now detects a zip-packaged payload, extracts the real `.elf`
  from inside it, and sends that. Affected the recommended chain on every
  platform (desktop and Android).

- **Android: your settings now survive app updates.** Earlier Android
  builds were each signed with a throwaway key, so installing a newer
  version meant uninstalling the old one first — which wiped all your
  PS5 Upload settings. Releases are now signed with a single stable key,
  so new versions install **in place** and your settings carry over,
  just like on the computer. (One-time step: uninstall the current build
  and install this one; every update after that keeps your settings.)
- **Settings included in device backup.** Your settings are now part of
  Android's backup/restore, so they can also come back after a full
  reinstall or a move to a new phone.

---

## 2.19.1

- **Android: fixed the engine showing red.** On the 2.19.0 Android build
  the app couldn't reach its own built-in engine, so the status bar
  showed **engine** in red and transfers couldn't start. Release Android
  builds block plain-HTTP loopback traffic by default; the app now
  permits it for its own local engine only (everything else stays
  blocked). Desktop builds were never affected.

---

## 2.19.0

The notifications-everywhere release — plus the first Android build.

- **System notifications.** PS5 Upload can now post to your computer's
  notification center (macOS, Windows, Linux — and the Android shade)
  when a transfer finishes or fails while the app is in the background,
  so you don't have to keep it in front of you. Toggle it under
  **Settings → Notifications**.
- **The PS5 tells you too.** Uploads now flash a "started" and a
  "complete" message on the console screen itself.
- **No more sleep-interrupted transfers.** Your computer is kept awake
  automatically for the duration of any upload, download, or install.
  The Settings switch is reworded to make clear it keeps the machine
  awake while PS5 Upload is open.
- **Android (preview).** The first experimental Android build — the same
  interface, with mobile-friendly navigation, safe-area handling, and our
  app icon. It connects to and manages your PS5 over Wi-Fi today; download
  the `.apk` from the release assets to try it. Treat it as early access.
- Reliability fixes across notifications and the release pipeline.

---

## 2.18.7

- **Choose where a `.zip` unpacks.** When you pick a `.zip`, the Upload
  screen now asks **"Where should the .zip unpack?"** with two options,
  each showing a live preview of where the files will land:
  - **Put everything in a new folder named after the zip** (the default,
    unchanged from before) — best for a plain `.zip` of loose game files.
  - **Extract the contents straight into the destination** — no wrapper
    folder. Use this when the `.zip` already contains the game's own
    folder (e.g. `CUSA12345/`), so it doesn't end up double-nested.
  The choice applies to one-shot uploads, queued uploads, and mirroring
  to other consoles alike.

---

## 2.18.6

A correctness + hardening sweep — 16 fixes found by a deep multi-agent
audit across the engine, desktop app, and tooling, plus a release-pipeline
fix so new versions publish automatically.

- **Releases now publish on their own.** Tagging a release used to need a
  separate manual "publish" step that was easy to forget (v2.18.5 was
  tagged but never published because of it). The publish workflow now
  fires automatically on the version tag, with the manual trigger kept as
  a fallback.
- **Hostile/corrupt `.zip` files can no longer crash the preview.** A
  crafted ZIP64 archive could make the engine abort while inspecting it
  (a huge declared entry count, or an overflowing offset). Both are now
  clamped/checked.
- **Windows: `.ffpkg` extraction can't escape the chosen folder.** A
  malicious archive entry named like `C:evil.exe` could write outside the
  destination on Windows. Such names are now rejected.
- **IPv6 PS5 addresses work.** The address helper used to mangle IPv6
  literals (e.g. `fe80::1` became `fe80`), breaking every call to an
  IPv6-only console. IPv6 is now handled and bracketed correctly.
- **Several panels stop silently failing when you paste an `ip:port`.**
  The Saves thumbnails, Library panels, Disk Usage, Dashboard sensors, and
  Kernel Log now go through the canonical address helper, so a host typed
  with a port no longer produces a broken `ip:port:9114`.
- **Destructive menu items show as red again.** Delete/uninstall items in
  overflow menus referenced a non-existent color and rendered like normal
  items.
- **Better error guidance for stuck PS5 downloads** (`0x80B22101`) — the
  specific "clear the notification and retry" message is shown instead of
  a generic one.
- **Windows update/metadata fetches are memory-bounded even without a
  Content-Length**, the cross-device "file is still on disk" message now
  shows on Windows, the keep-awake toggle can't abort config loading, the
  Linux USB-drive picker no longer lists fixed/network mounts, archive
  uploads correctly clear their resume marker, a window-listener leak is
  closed, and the i18n prune tool works against the current locale layout.

---

## 2.18.5

- **`.zip` uploads — much faster scanning, with a live progress count.**
  Dropping a `.zip` game dump used to show "Inspecting…" with no
  feedback while the app walked the archive. On big dumps (60 GB+
  with tens of thousands of files), this could take long enough to
  trip the same "engine request failed: error sending request" timeout
  that 2.18.4 fixed for folder deletes — the user saw a baffling error
  even though nothing was actually broken. 2.18.5 makes the scan
  **dramatically faster** (effectively instant once the disk is
  awake) and the few seconds you do wait now show a live "Scanning
  archive… N entries" counter so you can see the app is working.
- **Clearer errors when a `.zip` can't be read.** Bad path, wrong
  file type, unsupported compression method — the message now tells
  you exactly what's wrong instead of a generic "engine request
  failed."
- **Fix: the "extracted" size in the .zip preview was sometimes
  blank.** Archives made by some tools (notably `bsdtar` on macOS/Linux
  and anything using libarchive) set a flag that the old code couldn't
  read past, so the Upload card would show file count but a blank
  "extracted" size. Now you see the real expanded size for every
  archive.
- No payload changes needed; this is a desktop-app-only release.

---

## 2.18.4

- **Hotfix for "engine request failed" on huge folder deletes/copies.**
  Deleting (or copying / moving) a folder with tens of thousands of
  files on the PS5 surfaced as `engine request failed: error sending
  request for url (http://127.0.0.1:19113/api/ps5/fs/delete)` after
  about a minute — even though the operation was still running and
  eventually succeeded on the console. Cause: the desktop app's
  HTTP client to its own embedded engine had a 60-second ceiling
  that wasn't long enough for big-tree operations (the PS5 needs
  many minutes to walk and unlink tens of thousands of inodes).
  v2.18.4 raises the ceiling to one hour for the three destructive
  endpoints (`fs/delete`, `fs/copy`, `fs/move`), matching the
  engine's own internal deadline. Other endpoints stay at 60 s so
  a wedged sidecar still surfaces fast.
- No payload changes needed; this is a desktop-app-only fix.

---

## 2.18.3

- **Hotfix for multi-file upload crash.** A user reported uploading a
  large game folder (~46,000 files / ~13 GB on disk) with v2.18.2
  consistently fails partway through with "PS5 stopped responding."
  Reproduced and tracked down: the buffer-size bump shipped in
  v2.18.2 (per-shard I/O buffer from 4 MiB to 8 MiB on the PS5)
  doubled the per-shard malloc/free pressure on the multi-file
  upload path. On folders with many non-packed files (each one
  separately spawning the on-PS5 writer thread + 2 × 8 MiB buffer),
  the PS5's heap fragmented faster than its allocator could
  compact and the payload listener died after roughly 5 minutes.
- **What changed:** the buffer is reverted to 4 MiB. v2.18.2's
  measured speed change on the original PS5 was within run-to-run
  noise anyway, so reverting costs you nothing observable.
- **Reload the payload** after upgrading. The buffer-size lives in
  the on-PS5 ELF, not in the desktop app.

---

## 2.18.2

- **Background:** a user reported sustained single-file upload speed
  dropping from "100 MB/s before" to "30 MB/s now" after switching
  console hardware. We measured carefully and the cause is the
  underlying PS5 model's internal-SSD write speed — the original
  PS5 sustains ~30 MB/s on this code path; the PS5 Pro sustains
  meaningfully more. Both numbers are network-fast (the host pushes
  bytes into the PS5 at gigabit line rate) but disk-bound at the
  console end.
- **What changed in this release:** the transfer layer was tuned
  toward fewer/larger frames and bigger writer-thread buffers on the
  PS5 (64 MiB shards, 256 MiB inflight, 8 MiB writer slots, up from
  32/64/4 respectively). On a 10 GB `.exfat` over wired gigabit the
  measured wall-clock change was within run-to-run noise — small
  positive on the writer-wait portion, small negative on the
  per-shard overhead, net-neutral. The changes ship anyway because
  they are at worst neutral on every console class and are a
  better default for any future console with a slower destination.
- **What this release does NOT do:** there is no headline speed
  improvement for original-PS5 single-file uploads. We are honest
  about that. Going materially past the current ceiling needs
  payload-side changes deeper than buffer tuning (e.g. a third
  writer-slot for more producer headroom, or a different write
  pattern); we'll trial that in a future release.
- **Reload the payload** after upgrading to pick up the writer-slot
  change. An older payload still pairs fine with this app.

---

## 2.18.1

- **Picking a large game folder now shows what the app is doing.**
  When you pick a folder with tens of thousands of files, the
  Upload + "Add to queue" buttons used to grey out for ~30 seconds
  with no visible feedback. The source card now shows a clear
  "Scanning game folder…" banner with a hint explaining the wait,
  and hovering the disabled buttons tells you why.

---

## 2.18.0

- **The "Finalizing on PS5" wait now shows a live counter.** When a
  big folder upload reaches 100% and enters the PS5-side commit
  phase, the row used to sit on a generic "Finalizing on PS5"
  badge with no movement for 10–30 minutes. The PS5 now streams
  per-file progress back to the app while it's committing, so you
  see "Finalizing on PS5 — 12,400 / 84,216 files" climbing through
  the wait. Same signal in the Upload screen banner, the Upload
  Queue row, and the Activity tab.
- **Old payloads still work.** If you haven't pushed the new PS5
  payload yet, the upload still completes — you just see the same
  countless "Finalizing on PS5" badge as before. New payloads
  enable the counter automatically; nothing for users to toggle.

---

## 2.17.9

- Internal lab tool fix only. The `ps5upload-lab transfer-dir`
  command's post-commit verification step was calling the wrong
  PS5 port and showing a spurious error after every successful
  multi-file upload. The fix lives in the developer lab tool;
  no user-facing change.

---

## 2.17.8

- Internal cleanup pass after the 2.17.3 → 2.17.7 rapid-fire shipping.
  No user-visible behaviour changes — comments and inline rationale
  brought in line with reality (the commit-timeout helper now covers
  both single- and multi-file paths, the begin-timeout helper covers
  only multi-file as designed, throughput recording's known bias is
  documented, and the unused `MAX_AGE_MS` constant carries an explicit
  "reserved for P3" note so future readers don't try to wire it
  without context).

---

## 2.17.7

- **Uploading very large game folders no longer fails before the
  first file leaves your computer.** Folders with tens of thousands
  of files build a multi-megabyte "manifest" the PS5 has to receive
  and parse before any upload bytes are sent. On real hardware that
  parse step can take longer than the previous 30-second cap on a
  single request — meaning the upload failed instantly with
  "Resource temporarily unavailable." The app now waits up to 5
  minutes for the PS5 to acknowledge that manifest before giving
  up. Once acknowledged, normal transfer continues unchanged.
- Verified end-to-end on a 169,401-file / 162 GB game folder upload
  (Ghost of Yotei). Total upload time on the test rig: 3 h 13 m,
  with 19.5 min of post-100% PS5 commit (still well within the
  30-minute commit window we shipped in 2.17.5).

---

## 2.17.6

- **Upload screen now tells you how long a huge folder will take
  *before* you click Upload.** For folders with 10,000+ files (game
  dumps with tens of thousands of files inside), the source-info
  card now shows a transfer-time estimate, a PS5-commit-time
  estimate, and a total — so the multi-minute wait after the
  progress bar hits 100% isn't a surprise. A short hint tells you
  Resume mode will save an hour or more on re-uploads.
- **The estimate sharpens after your first upload to each PS5.** The
  app remembers the throughput from your last successful upload to
  each PS5 host and uses that figure next time, instead of a generic
  default.

---

## 2.17.5

- **Huge game-folder uploads no longer fail during the "Finalizing
  on PS5" wait.** A user-reported 85,000-file upload (Ghost of
  Yotei) reached 100%, sat on the new "Finalizing on PS5" indicator
  for 10–15 minutes, and then said "upload failed." The PS5 was
  actually still committing — the app just stopped waiting too
  early. The wait window is now long enough to outlast realistic
  worst-case commit times (30 min cap), with TCP keeping the dead-
  PS5 case detectable as before.

---

## 2.17.4

- **The "kstuff-lite (EchoStretch)" entry in the Payloads catalog
  now points at the correct repository.** It was previously linking
  to `EchoStretch/kstuff` (the full build); the entry's display name
  said "kstuff-lite" so the download was a different artifact than
  the one named. Now correctly resolves to
  `EchoStretch/kstuff-lite`.

---

## 2.17.3

- **Uploading a game folder with tens of thousands of files no
  longer freezes the app.** The per-file status list was trying to
  render every entry to the DOM on every poll tick — for a 50,000-
  file folder that pinned the main thread until the upload finished.
  The list now shows a moving window around the file currently
  being sent (current row + a slice of what's coming up + a slice of
  what just finished). Small folders are unchanged.

---

## 2.17.2

- **Rebooting your PS5 from the Hardware tab no longer shows a fake
  error.** The reboot itself always worked, but the app would
  display `power: EOF while parsing an object at line 1 column 28`
  right after, because the payload's "ok, rebooting now" reply was
  missing one byte. Fixed on both ends.

---

## 2.17.1

- **Big multi-file uploads no longer look frozen at 100%.** When all
  the bytes have reached the PS5 but it's still committing the file
  index — which can take many minutes for folders with tens of
  thousands of files — the row now shows a clear "Finalizing on PS5"
  badge with a hint telling you not to close the app. Same signal on
  the Upload screen, Upload Queue, and Activity tab.
- **Average-speed readouts on past uploads now show the actual number**
  instead of the literal text `{speed}`. Cosmetic bug across every
  language.

---

## 2.17.0

The v2.16.1 release pipeline didn't make it out — an ESLint failure on the
preflight banner string blocked the release run. 2.17.0 ships everything
that was meant for 2.16.1, plus the fix.

- **Game folders uploaded with ps5upload now launch first try.** Previously
  some folders would land on the PS5 but refuse to launch with `CE-107750-0`,
  while the same folder over FTP worked. Fixed at the source: files now land
  with the right permissions inherently, no after-the-fact step.
- **Live sensors auto-update again.** Temperatures, clock, and power readings
  refresh every 5 seconds on the Hardware screen via a new direct-read path
  that no longer briefly suspends the PS5 UI. The manual "Read sensors"
  button has been removed — it's automatic now.
- **"Find PS5s on the network" now finds yours even when your router
  suppresses mDNS.** A short LAN sweep runs as a fallback so the button never
  comes back empty just because of an unfriendly access point.
- **Hardware → PS5 system log.** Optional collapsible panel that shows the
  PS5's kernel log (the same data underlying `dmesg`). Handy when diagnosing
  homebrew payload issues without leaving the app.
- **Upload preflight no longer fails silently.** If the destination probe
  can't reach the PS5, you now see a clear inline error instead of the
  Upload button briefly spinning and then doing nothing.
- **Install Package: much more reliable.** The "Stream" install method now
  actually works (a v2.16.0 regression made every streaming install 500;
  fixed). System pkgs (NPXS-prefix) get a clear amber badge in the queue
  before you try them. Cancelling a multi-GB install asks for confirmation
  first. Failed installs show actionable messages for the common Sony
  error codes ("clear PS5 notifications", "out of space", etc.) instead of
  raw hex. The install panel also shows which path (in-process,
  ShellUI-RPC, or legacy BGFT) accepted your request, and the URL the PS5
  fetches the pkg from uses the pkg's canonical content-id as the filename.
- **First-install no longer looks frozen.** When you click Start on the
  install queue, a banner now shows "Preparing PS5 — checking / pushing
  payload…" while the desktop verifies / refreshes the payload, instead of
  ~30 seconds of silent waiting.
- **Stopping the queue mid-install no longer orphans the row.** Rows that
  were "running" when you click Stop now correctly go back to "pending" so
  the next Start picks them up.
- **Install preflight banner internals.** Refactored to carry
  `{ message, ownerRunId }` instead of embedding the run-id via a zero-width
  space in the banner string. Same user-visible behaviour; fixes the
  no-irregular-whitespace ESLint failure that blocked the v2.16.1 release
  pipeline.

---

## 2.16.0

- **Folder uploads survive network blips.** Multi-hundred-GB game folders that
  used to die on a single transient drop now reconnect and resume automatically
  — same resilience single-file uploads always had. A 7.3 GiB / 1007-file game
  folder now uploads cleanly in one shot on real hardware.
- **Much faster on big folders.** Multi-GB files inside a folder upload now
  preallocate disk space up front, removing the slow-down that hit long
  transfers mid-stream. ~40 MiB/s sustained over gigabit Ethernet in testing.
- **Honest error messages on upload failures.** When something actually goes
  wrong mid-transfer (drive full, drive disconnected, etc.) the app now tells
  you *why* instead of the generic "PS5 stopped responding."
- **macOS junk filtered out.** Uploads from external drives no longer ship
  `._*` AppleDouble metadata files into your PS5 game folders.
- **New docs: direct-Ethernet setup.** The FAQ now has a per-OS guide
  (Windows 11, macOS, Linux) for cabling the PS5 straight to your computer —
  the most stable + fastest upload path for huge games.

---

## 2.15.0

- **Folders with lots of tiny files now upload reliably.** Games like Astro
  Bot could fail with a `packed_unsupported` error — most often when resuming.
  Fixed.
- **Big uploads no longer die when your computer sleeps.** While an upload,
  download, or install is running, ps5upload keeps the computer awake
  automatically (macOS, Linux, Windows), then lets it sleep when idle. The
  Settings → Keep Awake toggle still works on its own for idle use.
- **Native Linux packages.** Releases now ship a `.deb` (Debian/Ubuntu) and
  `.rpm` (Fedora/RHEL/Bazzite) alongside the AppImage. These need a recent
  distro (glibc 2.39+: Ubuntu 24.04+, Debian 13+, Fedora 40+).
- **Safer folder uploads.** If the PS5 dropped mid-upload (rest mode or power
  loss), a transfer could finish "successfully" with a file that was secretly
  incomplete. It now fails clearly instead, and Resume re-sends only what's
  missing — even after a full power-off.
- **Docs:** how to keep long uploads alive (the PS5's own rest-mode timer)
  and when to use Resume.

---

## 2.14.0

A stability-focused release.

- **Fixed: the Hardware screen could power off the PS5.** Live temperature,
  clock, and power are now read on demand instead of auto-polling; system info,
  uptime, storage, and the clock stay live.
- **Linux white screen fixed** for the AppImage on double-click (Ubuntu /
  SteamOS / NVIDIA), not just when launched via `PS5Upload.sh`.
- **Diagnostics and exports now save** — the bug-report bundle and the
  Settings / Search / Stats exports were failing silently.
- **Send Payload** now enables the Send button on the first file pick.
- **Payload playlists** can be reordered, with a one-click "recently run" list.
- **Zip uploads** show a clear message for unsupported compression, and large
  archives no longer hang while being inspected.
- **Clearer install errors** when the desktop engine or PS5 helper isn't ready.
- Plus a batch of safety and correctness fixes under the hood, including two
  PS5-payload memory-safety fixes.

---

## 2.13.0

**Upload a `.zip` and it lands extracted on the PS5.** Keep a game dump as a
single compressed `.zip` on your PC — smaller and easier to move around — and
upload it directly. ps5upload decompresses it on your computer and streams the
files straight into the fast-transfer pipeline, so they arrive already
extracted on the console — no manual unzip, and no temporary full-size copy
on your disk. The Upload screen previews what the archive expands to (e.g.
"12 GB zipped → 47 GB extracted · 1,204 files") and detects the game's title
from its `param.json`. Resume, excludes, the bandwidth cap, and multi-console
mirroring all work just like folder uploads. ZIP only — `.rar` stays
unsupported (modern scene `.rar` is split + encrypted; unpack it first).

**Reliability fixes (verified on real hardware):**

- Folder downloads no longer double-nest (files landed at `…/foo/foo/`) and
  no longer stop at 256 files — large directories now paginate correctly.
- Uploading a single empty (0-byte) file works instead of failing at commit.
- Upload-queue failures show the plain-language hint (e.g. "PS5 ran out of
  space — click Retry to resume") instead of a raw error, and per-file
  progress stays accurate when a transfer resumes.

**Polish across the app:**

- Rename (single and bulk) refuses to overwrite an existing file, matching
  the guard the Move dialog already had.
- Fixed several stale-data-after-host-switch bugs on the Hardware and
  Volumes screens, and a Power control that showed a success line and an
  error at the same time.
- Disk Usage shows a drillable list for a folder whose children are all
  subfolders, instead of a blank panel.
- Smaller touches: a first-run installer Cancel button, correct Library
  spinner labels, bulk screenshot/rename that continue past a failed item,
  and localized Connection step messages.

**Hardening.** Untrusted `.ffpkg`/UFS2 images and upload manifests are now
validated before use — path-allowlist checks, bounded allocations, and depth
caps — and hosting a large package over HTTP serves it completely instead of
silently truncating.

**Linux white-screen fix (Bazzite / SteamOS / NVIDIA).** The `PS5Upload.sh`
launcher now disables WebKitGTK's accelerated compositing path, so the app no
longer opens as a blank white window on affected GPU/compositor stacks.
Launch via `./PS5Upload.sh` (the recommended entry point), and see the FAQ's
"white screen on Linux" entry for the rare stack that needs more.

---

## 2.12.1

Audit-fix + CI repair point release. 2.12.0's release build failed
at link time because the bundled SDK pin (v0.38) predated the
`getloadavg()` libc symbol our new load-average telemetry depends on
(added in SDK v0.39). Fixing that plus seven adversarial-audit
findings from a multi-agent pass-2 sweep:

- Bumped pinned ps5-payload-sdk to v0.39 in CI + release workflows
  so payload links cleanly against the version we develop with.
- Hardened the SMP-meta control parser against embedded-NUL/control
  byte injection that could false-match action prefixes.
- Closed a race in the SMP-meta worker initializer where a concurrent
  caller could see "watcher started" while the pthread had actually
  failed to create.
- Added `O_NOFOLLOW`/`O_EXCL` to the appmeta heal copy so a hostile
  package can't symlink-redirect writes into system paths.
- Serialized the fan threshold ioctl + pin update so concurrent
  callers can't leave the kernel and the auto-reapply pin out of
  sync.
- Tightened the SMP-meta run-now trigger so triggers arriving during
  a sweep are no longer dropped.
- Made the SMP-meta interval setter refuse the update when the JSON
  payload omits the interval field, instead of clamping to the
  floor.
- Added a static repo-host allowlist for the catalog (github.com +
  git.earthonion.com) so a hypothetical malicious catalog PR can't
  silently point at an arbitrary HTTPS host.

---

## 2.12.0

High-level fixes and packaging cleanup:

- Shell is now stateful by session: `cd /data`, then `ls` or `pwd`,
  keeps the expected working directory across commands.
- Fixed shell argument parsing so commands with paths, like
  `cd /data` and `ls /data`, no longer collapse to the first word.
- Added live-test coverage for shell cwd persistence and a lab CLI
  command for direct shell testing against a running payload.
- Improved Linux release guidance around AppImage/WebKitGTK startup
  issues on Fedora/Bazzite-style systems.

---

## 2.11.0

Phase 1 of a 4-phase design coherence pass surfaced by a 4-agent
audit (IA, workflow walkthroughs, conceptual model, cross-feature
inconsistency). The other 3 phases (rename + IA restructure +
shared primitive extraction) are intentionally scoped to follow-up
releases — they touch many call sites and want their own focused
verification windows.

This release lands 5 discrete fixes that fell out of the audit as
real user-visible bugs, none of which were on the radar before the
review:

- **The OperationBar at the bottom now lights up for Upload Queue
  and Install Queue runs.** Previously `activityWiring.ts` only
  subscribed to 3 of the relevant stores; queue runs (Upload Queue
  Start, Install Queue Start) fired real engine transfers but the
  ActivityBar / Activity tab stayed dark — "where do I look to see
  what's happening?" had inconsistent answers depending on which
  surface kicked off the work. Now every queue item start/progress/
  terminal forwards into activityHistory, so cross-screen "what's
  in flight" reads from a single source again.
- **The Upload screen and the Upload Queue panel are now mutually
  exclusive.** The PS5 payload's transfer port is single-client, so
  starting the queue while a one-shot upload is in flight (or vice
  versa) would block at the socket while both UIs displayed
  "running". The Upload button now disables with an explanatory
  tooltip while the queue runs; the queue Start button does the
  symmetric disable on one-shot in-flight. "Add to queue" stays
  enabled because it's a staging action, not a network one.
- **AppShell drag-drop now uses `safeUnlisten`** to match Upload +
  InstallPackage. Was the lone holdout using a bare `try/catch`
  that the global unhandled-rejection handler from 2.7.1 only
  caught after-the-fact; this brings every drag-drop site to the
  same pattern and prevents the next regression of forgetting it.
- **First-Run wizard step numbers are now 1/2/3** instead of 1/3/4.
  `SetupCard index={3}` was a leftover from a removed step 2 — the
  numbers in the UI looked like a typo without a footnote.
- **Default PS5 host is now empty** (was hardcoded
  `192.168.137.2`, the USB-tether-on-Windows-ICS gateway). Wrong
  for ~95% of users, who clicked Check on first launch, got a red
  error, and may not have noticed the field already had a value.
  Empty default lets the placeholder (`192.168.1.50`) do its job
  and forces the user to read what they're typing. The Discover
  panel remains the recommended onboarding.

### Deferred to Phase 2-4

- **B3** (real cancel — payload-side ABORT_TX frame) needs a
  C-payload change plus hardware verification; held for a focused
  payload session.
- **B4** (open-coded poll loops in Library/FileSystem) and **B8**
  (dual `toMgmtAddr` signatures) get fixed when the Phase 3
  primitives (`useCancelableJob`, `lib/addr.ts`) land — extracting
  them now would mean two refactors of the same code.
- **Phase 2 + 4** (vocabulary cleanup + sidebar IA restructure +
  Send Payload / Payload library merge with tabs + Settings split)
  is a separate i18n-heavy release with ~300 translation key
  changes; held until the primitive refactor is in (Phase 3) so
  renames land on stable shapes.
- **Phase 3** (extract `useCancelableJob`, `lib/addr.ts`,
  `useStaleHostGuard`) is a substantial refactor pass: ~300 new
  LOC of primitives, ~600+ LOC of duplication removed, touches 5
  long-running-action stores and ~40 call sites. Wants its own
  focused session with careful test coverage.

The full audit lives in this session's notes; the design report
identified ~20 actionable items across the 4 phases, with credit
also given to 5 things the team has clearly designed exceptionally
well (the OperationBar contract, Saves' handleRestore host guard,
transfer.ts' resume architecture, Connection's VersionBlock
rechecking UX, InstallPackage's diagnostic block).

---

## 2.10.0

Adds a full **Date & Time settings** panel to the Hardware screen
that exposes the PS5's timezone, daylight-saving policy, NTP
auto-sync flag, date/time format preference, and tzdata version —
all read/writable from ps5upload. To the best of our research (see
`reference_ps5_date_registry_keys.md`), ps5upload 2.10.0 is the
first public PS5 homebrew project to write to the
`SCE_REGMGR_ENT_KEY_DATE_*` registry namespace. Write side is
marked experimental until per-key behaviour is confirmed on real
hardware.

**Important — what this does and doesn't do.** Six community-
known gotchas are surfaced inline as an expandable warnings panel:

- The PS5 has **two clocks**: the user-visible wall clock (which
  this panel reads and writes) plus a SAMU-protected secure RTC
  that signs trophies and licenses. **Setting the wall clock
  cannot fake trophy timestamps.**
- Setting the clock far in the past breaks PSN sign-in (TLS cert
  `notBefore` validation fails).
- Setting the clock far in the future breaks game cert validation
  (GTAV-stuck-at-90%-load class).
- "Use Sony's NTP" silently re-syncs the wall clock on every
  reboot — manual time doesn't persist unless you turn it OFF
  first.
- DST rules are bundled in the firmware's tzdata; recently-changed
  regions (Lebanon 2023, Mexico 2022) may be wrong until the next
  firmware update.
- Write side is novel territory; Sony's Settings will reset any
  field that misbehaves.

### What landed (new code paths)

- New payload module `payload/src/sys_registry.c` — generic
  `sceRegMgrGet/SetInt`, `GetStr`, and `sceRtcGetCurrentNetworkTick`
  wrappers via `dlsym(RTLD_DEFAULT, ...)`, same envelope our
  existing `sys_time.c` already uses for
  `sceSystemServiceSet/GetCurrentDateTime`.
- New FTX2 frames 136-139 (`TimeStateGet`/`Ack`/`Set`/`Ack`) and
  matching `runtime.c` handlers (`handle_time_state_get` /
  `handle_time_state_set`) that read every DATE key best-effort and
  surface per-field availability flags so the desktop can degrade
  gracefully when a key isn't reachable on the user's firmware.
- New Rust types `PsTimeState`, `PsTimeStateSetRequest`,
  `PsTimeStateSetResult` in `ps5upload-core/src/sys_time.rs`; new
  `ps5_time_state_get` / `ps5_time_state_set` engine functions; new
  axum routes `/api/ps5/time/state/get` and `/api/ps5/time/state/set`.
- New Tauri commands `ps5_time_state_get` / `ps5_time_state_set`
  registered in `lib.rs::invoke_handler`.
- New `DateTimeStateCard` component on the Hardware screen.
  Renders below the existing "System time" card. Tz/DST/format are
  staged in a pending-edit buffer and committed in one "Apply"
  click — same UX shape as Sony's Settings. The Apply response
  surfaces per-field rc + err_code so the user sees exactly which
  writes Sony accepted and which were rejected.
- **NTP-drift indicator**: `sceRtcGetCurrentNetworkTick` (cached
  NTP-derived tick, not a fresh sync) shown next to the wall clock
  so a large divergence visibly flags "your manual time has drifted
  from what NTP would say".
- 41 new i18n keys, translated into all 17 non-English locales.
- New memory note `reference_ps5_date_registry_keys.md` documents
  per-key hardware-verification status and the rationale for which
  DATE namespace keys we deliberately don't expose (devkit /
  unknown blob formats).

### What the panel intentionally does NOT do (research, then deferred)

- **Secure-RTC manipulation** (trophy timestamp clock) — requires
  kernel patches and per-firmware offset tables, out of scope.
- **NTP-server override** (`DATE_rtc_net`) — bin8 blob format isn't
  reverse-engineered yet; wrong write could brick the NTP daemon
  until Settings → Init.
- **Synthetic NTP-tick injection** (`sceRtcSetCurrentNetworkTick`) —
  unknown impact on Sony's sync daemon and trophy / license state.

These are documented in the research note for a possible later
release after community verification.

---

## 2.9.0

A 4-agent self-audit (race conditions, security, silent failures,
resource cleanup) surfaced ~30 issues. This release bundles the 4
data-loss-class bugs, 7 medium-severity security findings, the
6-screen host-stale-clobber family, and 5 standalone correctness
fixes. Total: 13 real fixes, with a long list of patterns the agents
investigated and verified clean.

### Data-loss / silent-corruption fixes (4)

- **Payload shard-write OOM no longer reports success.** Under PS5
  RAM pressure (kstuff loaded + other payloads alive + ShellUI bloat),
  `runtime_write_shard_persistent`'s malloc-fallback path was
  returning `0` from `drain_shard_data`, which the dispatcher
  interpreted as "shard persisted" — SHARD_ACK fired, the host
  advanced its cursor, the missing bytes were never retried, and
  the user saw "Upload complete" on a corrupt file. All 4 OOM /
  open-failure paths now drain-then-return `-1` with a stderr log,
  so the tx aborts cleanly and the user sees a real error. This
  bug was silently corrupting uploads for unknown duration.
- **Saves restore no longer wipes the wrong PS5 if the user
  switches roster mid-flow.** Restore goes confirm → file dialog
  → unzip → wipe → upload (often 30+ seconds for big saves). The
  recursive `fsDelete` previously used whatever IP was current at
  await-resolution time, so a roster swap during the dialog would
  silently target a different console. Now snapshots the host at
  click time and refuses with an explicit "Host changed during
  restore" error if it's no longer the same.
- **FileSystem screen no longer deletes the wrong file after fast
  navigation.** A slow `ps5_list_dir` (1-3s on big `/data` trees)
  resolving AFTER the user navigated to a deeper folder would
  display the OLDER directory's contents under the NEWER URL. A
  per-row Delete click joins the CURRENT path with the displayed
  name — so the user thinking they're deleting `/data/foo`'s
  "screenshots" could actually delete `/data/homebrew/screenshots`
  if a coincidentally-named file existed there. The refresh now
  drops stale results via probed-host + probed-path guards.
- **`transfer.ts` mount no longer leaves RW when user picked RO.**
  Starting a second image upload with a different `mountReadOnly`
  flag while a previous `fsMount` was in flight produced a race
  where the OLDER mount could win the same mount point. Now
  best-effort unmounts the superseded mount before returning,
  closing the silent RO/RW divergence window.

### Security hardening (3 Medium → 0)

- **`/pkg-host/*` URL is now bound to the PS5 it was issued for.**
  Previously any host on the LAN that could observe the PS5↔engine
  TCP stream (promiscuous WiFi, ARP-spoof, SOHO router admin) could
  recover the session UUID from the first GET and hammer the URL
  with Range requests to drive 16 MiB allocations per call, OOMing
  the engine and potentially the Tauri shell. Now compared against
  the session's recorded `ps5_mgmt_addr`; loopback callers still
  allowed for dev workflows. Logs every reject with peer + expected.
- **Payload `is_path_allowed` now blocks symlink-escape.** The
  lexical check confirmed paths started with `/data`/`/mnt/...`,
  but a symlink in a user-mounted `.ffpkg` (e.g.
  `/mnt/ps5upload/usermount/evil → /system_ex`) escaped — the
  subsequent open() followed the symlink and operated on the
  forbidden target. Same CWE-59 class as CVE-2007-2374. Now calls
  `realpath()` and re-validates the canonical form; symlinks
  pointing outside the allowlist refuse with a stderr log.
- **Engine planner's `spawn_blocking` cleanups now timeout at 10s.**
  The 3 staging-file cleanup tasks in `pkg_install.rs` used bare
  `fs_delete` with the default 30s socket timeout PLUS waiting for
  ACK; a wedged PS5 (kernel hang, payload crashed, unreachable
  LAN) parked a blocking-pool worker AND a TCP socket per call.
  Repeated register-rejects could stack and exhaust the 512-thread
  pool. Now uses `fs_delete_with_timeout(Some(10s))`.

### Host-stale-clobber pattern across 6 screens

Ported `Library`'s `probedHost` + `isStale()` guard to:
**Saves, Volumes, Screenshots, Hardware (both `refresh` and
`refreshPs5`), SendPayload (`probeFile`)**, and **InstallPackage
(`addPkgPath`)**. Each had the same shape — slow async call
resolves after the user switched PS5, OLD host's data lands in
state attributed to NEW host. Most were P1 (misleading UI), but
combined with the Saves restore P0 they enabled the
"wipe-wrong-console" cascade above. Six bugs closed by adopting one
proven template.

### Other correctness + DX wins

- **Payload `posix_fallocate` ENOSPC now aborts the tx immediately**
  instead of silently falling back to sparse `ftruncate`. Front-of-
  60GB-upload disk-full is information the user needs NOW, not 50
  GB later via a piecewise "open failed" message.
- **Save backup no longer produces empty zips on `file_type()`
  failure.** `flatten_wrapper_subdirs`'s 4 `.unwrap_or(false)` sites
  silently treated I/O errors as "not a match," sometimes descending
  past real data layers and producing empty backups that the user
  was told succeeded. Now propagates the error with path context.
- **Engine planner skips + warns on metadata failure** instead of
  defaulting to `size=0` (which corrupted the `total_bytes`
  denominator and surfaced later as a misleading "open <path>: io
  error" mid-transfer).
- **`engineLogsTail` now escalates after 10s of failures.**
  Previously retried silently forever — a permanently-broken
  bridge (engine binary corrupt, wrong-arch, hung sidecar) hid the
  very logs the user would need to diagnose it. Now emits one
  `log.error` after 10 consecutive failures, with a recovery log
  if it comes back.
- **Payload binaries no longer git-tracked.** `payload/ps5upload.elf*`
  are now `.gitignore`d. CI rebuilds them from C source on every
  release (`make payload`), and the desktop build script errors
  with a clear "Build it first: make -C payload all" if missing.
  Closes the "binary churn after CI run" friction we hit twice in
  2.8.0 development AND the risk of a contributor shipping a
  desktop build that embeds a stale payload.

### Things the audit verified clean (NOT bugs)

For credit + future reference: agent findings that turned out to
be false positives — `Hardware` tickers DO gate on
`useDocumentVisible()` (just at the call site, not the deps),
`extract_json_string_field` DOES handle JSON escape sequences
correctly (via `json_string_end`/`json_copy_unescaped_string`
helpers, just at a different layer), and the existing
`payloads_release` stale-cache already handles network errors
(but didn't handle HTTP 4xx/5xx, which 2.8.0 fixed). Two false
positives out of ~30 findings — trust-but-verify rule paid off.

---

## 2.8.0

This release lifts a handful of ideas from sonicloader (sister
project) after a deep cross-read of their PKG install path. Three
concrete improvements landed; the big one — bundling DPI as a new
install tier — is split into a catalogue entry now and a full
install-runner integration in a follow-up release.

Also fixes a long-latent Upload-screen race that was held back from
2.7.x for verification.

- **The Upload screen no longer shows the wrong file/folder in the
  destination preview after picking a second source.** When
  inspectFolder for the first pick resolved AFTER the user had
  already picked a different source, its closure-captured `path`
  would overwrite the newer source.path — the destination preview
  then rendered the OLD name even though the user had moved on, and
  hitting Upload would land the wrong source at the displayed path.
  Fixed by guarding the post-await `set()` with `get().source?.path
  === path` so stale inspect results are dropped. 4 unit tests
  cover the race patterns (folder→folder, folder→file, stale
  failure, no-race control).

- **Staged-install PKGs now land on the PS5 as `<ContentID>.pkg`
  instead of `<queue-id>_<ts>.pkg`.** Sony's installer keys on the
  basename for some FW points and silently rejects mismatched
  names — a class of "PKG installer rejected the file" failures
  that looked like the PKG was bad but were actually a naming
  mismatch. Fix is symmetric with sonicloader's
  `canonicalise_pkg_filename` (homebrew.c:436). Falls back to the
  legacy `<id>_<ts>.pkg` shape when the PKG header has no parseable
  ContentID, so malformed homebrew PKGs still get a shot at install.
- **The Payloads release info now survives a GitHub outage.** The
  cache was already saving release JSON on disk and falling back on
  network errors, but a 403 (rate-limited) or 5xx (Cloudflare
  hiccup) bypassed it — the user saw "fetch failed" even when a
  perfectly good cached snapshot was sitting there. Now any non-2xx
  response (or malformed body, or read error) also falls back to
  the cached snapshot, with a yellow "couldn't refresh — showing
  cached" banner so it's clear the data might be stale. Pattern
  ported from sonicloader's `src/releases.c:383-409` with the
  `refreshError` field name kept.
- **`ezremote-dpi` (cy33hc/ps5-ezremote-dpi) is now in the payload
  catalogue.** DPI is a long-lived install daemon that owns Sony's
  install state machine for a PKG's full lifetime, sidestepping
  the class of "install accepted then evaporates" bugs that hit
  cross-process callers. Install it from the Library tab. In a
  follow-up release the install runner will offer "DPI" as a new
  install method that proxies through it; this release lands the
  catalogue entry so anyone can install DPI today.

Sonicloader fields we explicitly verified we don't need to port
(already covered): persistent notification inbox (we have
`state/notifications.ts` with the same 64-entry ring + persistence
shape), /data → /user/data sandbox path rewrite (already in
`payload/include/config.h`), and the FTX2 wire protocol (strictly
more capable than their loopback DPI socket / chunked HTTP).

---

## 2.7.2

- **drakmor/kstuff-lite is now in the payload catalogue.** It's a
  fork of EchoStretch's kstuff-lite with a hot path for `.ffpkg`
  (UFS) mounting — measured 3-4× faster end-to-end — and lower
  overhead in the repeated mount/unmount cycles that ShadowMount+
  exercises heavily. Narrower firmware range (3.00 → 10.01) than
  the default kstuff (which covers 1.00 → 12.x via runtime NID
  resolution), so it's a sibling option, not a replacement. Browse
  to the Payloads tab to install. Pick only one kstuff variant —
  both write the same `/data/kstuff.elf` marker, and autoload runs
  whichever you put in your autoload list.
- **Library tab now nudges you toward the faster build if you
  actually use `.ffpkg` / `.exfat` images.** A small dismissible
  tip appears under the "Disk images" section header (only when
  you have at least one image in your library) with a one-click
  link to the drakmor repo. Translated in all 17 non-English
  locales.

---

## 2.7.1

- **Resending the payload now shuts down the running one first.**
  Before re-uploading to `:9021`, the desktop opens `:9114` and
  sends a graceful `Shutdown` frame (200 ms total budget). The old
  payload exits cleanly, the new ELF mmaps into a fresh process,
  and the cascade of stale-state errors after every resend is gone
  (most visibly the `pkg_install` retry storm on the Install Package
  screen, which was the old payload still answering long after a
  new one had been "loaded"). If nothing's listening on `:9114`
  (first boot, payload crashed), the pre-shutdown is a no-op and
  the send proceeds.
- **Sidebar no longer triggers React's "setState during render"
  warning.** A dev-only i18n missing-key warning was calling
  `console.warn` synchronously from inside `t()`; the patched
  `console.warn` in the log capture wrote into the logs store, and
  the Sidebar — which reads error-count from that same store —
  closed the loop. Warning is now deferred via `queueMicrotask`,
  so it still fires once per missing key but outside the render
  frame.
- **Tauri listener-teardown race is swallowed quietly.** When a
  webview unmounts mid-`unregisterListener` the inner Promise
  rejects with `TypeError: undefined is not an object (evaluating
  'listeners[eventId].handlerId')`. The listener is already gone —
  exactly what we wanted — so the global `unhandledrejection`
  handler now intercepts that specific message, prevents the
  default ERROR banner, and logs at `debug` instead.
- **Three missing i18n keys added in all 17 non-English locales:**
  `queue_strategy_overwrite`, `queue_strategy_resume`, and the
  pluralized `logged_error_one` / `logged_error_many` used by the
  Sidebar error chip. These were template-literal lookups the
  phantom extractor can't auto-detect; non-English users were
  seeing English fallbacks on the Install Package strategy buttons
  and the Logs nav badge.

---

## 2.7.0

- **New "Sync time" card on the Hardware screen.** Shows the PS5
  clock alongside your PC's clock plus the live drift between them
  (updates once a second). One click sets the PS5 system clock to
  match your PC's UTC time. Confirmation prompt before the set
  (clock changes can affect trophies, save timestamps, and DRM
  checks).
- The set goes through Sony's `sceSystemServiceSetCurrentDateTime`,
  which lives in `SceShellCore` IPC. Requires a ucred-elevated
  loader (kstuff or equivalent) — without it, Sony's authid check
  rejects the call and the desktop surfaces the Sony err_code with
  a hint to reload via kstuff.
- The payload bookends every set with a get-before + get-after and
  reports both unix epochs. On some firmwares the SDK stub returns
  rc=0 but the underlying syscall is a no-op; the desktop detects
  this (post-set unix more than 5 s away from the requested target)
  and renders a clear "PS5 reported success but the clock didn't
  actually move" warning instead of a misleading success message.

---

## 2.6.0

- **Stream install (DPI 2.0) is the new default for Install Package.**
  The desktop now serves the `.pkg` over HTTP and BGFT pulls + installs
  it in one pass — no upload step, no 2× disk space, native pause/
  resume from BGFT itself. The previous "upload then install" path
  stays available as a one-click fallback on the failure card for the
  rare LAN topologies where the PS5 can't reach the desktop's HTTP
  port (firewall, segregated VLAN).
- A new segmented control on the Install Package screen lets you pick
  the default install method; per-row badges (`stream` / `staged`)
  show at a glance which path each queued item is using.
- The engine-side HTTP serve route, BGFT URL handover, and Range
  support were already in tree — this release wires the UI choice
  through so the path actually gets used by default.

---

## 2.5.2

- **Windows `.exe` launches on a freshly-installed Windows 11**,
  including arm64. Previous releases dynamically linked the MSVC C++
  runtime (`VCRUNTIME140.dll`, `MSVCP140.dll`), which isn't preinstalled
  on a vanilla Windows install — especially Windows 11 on arm64, where
  almost nothing has pulled the Visual C++ Redistributable in yet. Users
  saw "The code execution cannot proceed because VCRUNTIME140.dll was
  not found." Both binaries shipped to Windows (`PS5Upload.exe` and the
  `ps5upload-engine.exe` sidecar) now statically link the MSVC CRT via
  `+crt-static`, so they're self-contained — no redistributable
  required.
- **Linux `.AppImage` launches on a freshly-installed Ubuntu 24.04+**.
  Ubuntu 24.04 dropped `libfuse2` from the default install, which the
  AppImage's type-2 self-mount needs at startup — so on a brand-new
  desktop the AppImage just failed silently. The release zip now also
  contains a `PS5Upload.sh` launcher that sets
  `APPIMAGE_EXTRACT_AND_RUN=1` so the AppImage self-extracts to `/tmp`
  instead of fuse-mounting — no apt install, no libfuse2, no kernel
  module. Users with libfuse2 already installed can still run the
  `.AppImage` directly if they prefer.
- A new **Fresh-Install Verification Matrix** in `TESTING.md` documents
  the historical "ships green, fails on fresh install" failure modes
  per platform/arch and the hands-on test pass that catches them before
  tagging.

---

## 2.5.1

- **Windows release `.zip` opens in Windows Explorer again.** The
  2.5.0 release workflow used `tar -a -c -f *.zip` (bsdtar /
  libarchive) to wrap `PS5Upload.exe`. bsdtar streams output, so it
  sets the zip local-header flag bit 3 ("data descriptor follows") —
  Windows Explorer's built-in unzip rejects bit-3 zips on many
  builds with "the compressed (zipped) folder is invalid", even
  though 7-Zip / WinRAR / unzip open them fine. The workflow now
  uses PowerShell's `Compress-Archive` (`.NET ZipFile`) which writes
  sizes + CRC in the header — guaranteed openable by every Windows
  Explorer build. If you grabbed 2.5.0 and saw the "invalid folder"
  error, this is the fix.

---

## 2.5.0

- **`.jar` payloads** can now be sent — both from the Send Payload
  screen and as steps inside playlists. Useful for BD-JB / BDJ-runtime
  loaders. A new collapsible reference under the port field lists
  typical loader ports per format (`.elf` → 9021 elfldr, `.js` →
  50000 WebKit-stage, `.lua` → 9026, `.jar` → 9025 BD-JB) with a
  note that custom loaders may listen on any port.
- **Sidebar nav and other data-driven UI** now translate correctly in
  all 17 non-English locales. Labels like "Dashboard", "Save data",
  "Screenshots", "Disk usage", "Payload library", "Kernel log", and
  "Shell" used to silently fall back to English even when the locale
  had a translation, because the keys never made it into the
  canonical English dictionary. A dev-mode console warning now
  catches any future occurrences of the same gap.
- **Full translation refresh** across all non-English locales —
  roughly 190 keys per locale of pending backlog caught up, including
  Connection screen, Upload status messages, Install Package
  diagnostics, and all the small UI fragments that had been showing
  in English for months.
- **Multi-pass bug sweep** fixed several real correctness issues
  across the engine, the Tauri shell, and the PS5 payload metadata
  parsers — including a payload-version flicker on transient probe
  misses, a library-refresh race on host switch, a Windows port-
  killer that could `taskkill` an unrelated PID, an unsafe drive-path
  acceptance in the USB autoloader wizard, and three corruption-error
  paths in the PKG / UFS2 parsers that always surfaced as a generic
  EOF instead of the descriptive `BlockOutOfRange` variant.
- **Internal**: every user-visible string in JSX is now enforced at
  build time to route through the translator — adding a hardcoded
  label is a lint error, not a silent gap.

---

## 2.4.0

- Save data backup is now a clean `<title_id>.zip` with just the image
  and sealed key inside — matches the format save-resigning tools use.
  Restores re-add the on-PS5 prefix automatically, so backups and
  resigner output are now interchangeable.
- Save backup correctly handles PS2/PSP-Classic titles whose layout on
  PS5 hides the real data inside nested wrapper folders; the backup
  zip now contains the actual save, not an empty folder or duplicate
  copies.
- Single-file uploads (.pkg / .ffpkg / large images) can now resume
  from where they stopped after a wifi drop or other failure — the
  next click of Retry picks up at the last acknowledged shard instead
  of restarting from zero. Retry budget for single-file uploads
  raised to survive several wifi blips per long upload.
- Pre-flight free-space check on the destination drive before a
  single-file upload starts. If the drive can't fit the file, you
  see a clear "needs X more GB free" message in seconds instead of
  the upload silently dying hours later.
- Failed-upload error cards now show a humanized hint (e.g. "PS5 ran
  out of free space — free space and click Retry") with the raw
  payload error tucked in a collapsible "raw error" expander for
  debugging.
- Install Package: better warning that the PS5 screen may go black
  during install — that's normal, the install keeps running.
- Install Package: queue progress now survives a tab switch — opening
  another tab and coming back no longer resets the in-flight bar.
- Listener cleanup race fixed across screens — no more occasional
  "TypeError: undefined is not an object" console errors during
  navigation or hot-reload.
- Startup is faster: language packs (18 locales, ~1 MB total) now
  lazy-load on demand instead of all-eagerly. The main JS bundle
  drops from ~1 MB to ~200 KB.

## 2.3.0

- Install Package: tries the in-process installer first (no home-screen
  flash on most pkgs); falls back to the ShellUI route only when Sony's
  installer requires it.
- Install Package: cleaner status — a row succeeds, fails, or rolls
  back. No more low-level "we couldn't extract pkg metadata" notes; if
  it fails, the error tells you why.
- Better error for DLC installs whose base game isn't installed yet
  (was previously a misleading "BGFT not available" message).
- Shell tab now works on PS5 (no `/bin/sh` on the console — built-in
  commands: `help`, `ls`, `cat`, `stat`, `ps`, `mount`, `df`, `id`,
  `uname`, `env`, `sysctl`, `hostname`, `echo`, `sleep`).
- Save data + Screenshots tabs now populate correctly (older builds
  used wrong filesystem paths and hex-vs-decimal user-ID parsing).
- Hardware → Network: lists real interfaces (eth0 / wlan / lo) via
  the FreeBSD getifaddrs fallback when Sony's API returns empty.
- Disk Usage: better text visibility — small folders no longer get
  cells too narrow to read, and the layout fills the window.
- Kernel Log: optional filter panel groups Sony's routine PSN /
  storage / framework chatter so you can focus on real issues
  (default: show everything; click Filters → "Hide Sony noise" to
  collapse).
- Mount modal: warns up front when the chosen path is in the Sony-
  reserved `/mnt/usb*` or `/mnt/ext*` namespaces, with one click to
  switch to `/mnt/ps5upload/`.
- Bundled-payload extraction now handles concurrent app launches +
  shows the real error if extraction fails (no more misleading
  "run make payload" hint).
- Smaller fixes: GoldHEN entry removed from the payload library
  (PS4-only); Compare PS5s tab removed.

---

## 2.2.61

**13-pass audit: boot reliability, install correctness, DoS hardening**

- Takeover handshake no longer hangs on a wedged previous payload
  (added a 2 s `recv` deadline) and tolerates big-COMMIT_TX tails
  (port-release wait bumped from 2 s to 10 s).
- Install path serializes correctly across files: the AppInstUtil
  install-start and status-poll calls in `bgft.c` now share the same
  Sony-API mutex as register / launch / uninstall in `register.c`,
  closing a FW 9.60 deadlock window where a status poll concurrent
  with a register on another mgmt thread could wedge the calling
  thread inside Sony's kernel stub.
- Browser-launch RPC now serializes against the rest of the Sony
  install/launch surface (was the only call site missing the mutex).
- pkg-host range responses capped at 16 MiB per request, preventing
  a malicious LAN client from forcing a multi-GB allocation by
  requesting `bytes=0-{total-1}` on a large pkg.
- ELF-loader (port 9021) destination rejects non-ELF files before
  connecting; .bin / .js / .lua flows on custom loader ports
  unaffected. Closes a silent wrong-file-picked failure where the
  loader received garbage and the UI showed "send succeeded" with
  no payload coming up.
- Boot-failure reasons now surface as PS5 toast notifications
  instead of vanishing into stderr (which is invisible on a
  :9021-loaded payload).
- Cleanup-on-failure for `pthread_create(mgmt)` no longer leaves a
  stale ownership record.
- Deleted ~159 LOC of dead code (`payload_loader.rs`); fixed several
  stale comments (notably the "we eagerly call
  register_services_init" claim that contradicted the actual code).
- Tests: +21 pinned (Rust connection.rs partial-write retry,
  probes.rs ELF-magic + size-cap + non-default-port behaviour,
  pkg-host range cap), 255 client TS tests still green.

---

## 2.2.60

**Install Package, Library Play / Unmount, sensor fixes**

- Install Package works end-to-end on FW 9.60: a three-tier pipeline
  routes Sony's installer through ShellUI's authid via ptrace RPC for
  game pkgs (CUSA / PPSA / PCSA / EP / UP). NPXS-prefix system pkgs
  get a fire-and-forget path with on-PS5 verification.
- Library Play always registers first (idempotent), retries with a
  DRM-type patch on rejection, then launches.
- Unmount unregisters every title inside the image first, so the
  dashboard stays clean — no ghost tiles, no stale title-id errors.
- Hardware sensors stop drifting over time: bgft.c restore is now
  retry-with-verify; the sensor retry path re-arms the debugger
  authid.

---

## 2.2.50 – 2.2.59

**Install Package: optional `file://` flow, mount visibility, audit
fixes**

- Install Package gains an optional PS5-side path (`file://` flow)
  for upload-then-install workflows.
- Mounted `.ffpkg` / `.exfat` at user-chosen paths surface in
  Volumes and the Library mount badge correctly.
- AppInstUtil error code humanization with actionable copy.
- Mount errors now go through a humanizer (especially nmount EPERM).
- Multi-pass audits across the install / mount paths: 9 + 4 fixes
  spanning SSRF defense, pagination, JSON parsing, retry semantics.

---

## 2.2.31 – 2.2.49

**Install Package tab, Library polish, switch to AppInstUtil**

- New Install Package tab: drop `.pkg` files, queue serial installs.
- Switched primary install backend from BGFT to AppInstUtil
  (compile-time linked) with synthetic task IDs to route status
  polls.
- BGFT: try multiple library paths and symbol-name variants before
  giving up.
- Library row: 7+ buttons collapsed into one primary action +
  Details + overflow menu. Play auto-registers; 60 s launch timeout.
- Library Game Details: cover art for both PS5 (`PPSA…`) and PS4
  (`CUSA…`) titles via title-id prefix routing, with hostname-allowlist
  SSRF defense and a per-platform cover-host regex.
- 18 languages reach 100%+ string coverage.
- Engine: graceful axum shutdown, install-queue persist debouncing,
  PKG session GC on a longer schedule.

---

## 2.2.26 – 2.2.30

**Live sensors and Launch on FW 9.60**

- Hardware tab returns real CPU / SoC temperature, frequency, and
  power readings on FW 9.60. Sony gates these APIs on caller pid =
  `SceShellUI.pid`; we route the calls through a ptrace-based RPC
  into ShellUI itself so the check passes.
- Library Launch starts games on FW 9.60 via the same RPC path.
- Process list switched to `sysctl(KERN_PROC_PROC)` with stable
  `kinfo_proc` offsets — real names show up, no per-firmware table
  needed.
- Audit pass: 27 bug fixes across payload, engine, and client —
  COMMIT_TX corruption guard, single-file resume reopen, spool
  fallback heap migration, atomic DRM patch, updater host pinning,
  download path-traversal block, JSON-escape-safe app register.
- Load order doesn't matter anymore — the loader can land before or
  after our payload; the next request picks up the new privilege.

---

## 2.2.25

**Library mount picker + Library search bar**

- Mount picker: pick volume, subpath, and name. Resolved path
  appears in real time. Last-used selection persists per host.
- Live search across Library: matches name, title ID, path, scope,
  volume; multi-word AND across fields.
- Payload `mount_point` field plumbed through engine, Tauri command,
  and TS API end-to-end. Older payloads gracefully degrade to the
  legacy name-only path.
- Audit hardening: hex-escape mount-tracker keys (collision-proof),
  zero-init out-buffers, picker syncs with live volume probe.

---

## 2.2.20 – 2.2.24

**Move-progress accuracy, FileSystem volume picker, engine lifecycle**

- FileSystem screen gets a volume picker dropdown above the
  breadcrumb. Last-browsed path persists per host.
- PS5 host now persists across launches.
- Library Move shows live byte progress on current payloads;
  threshold-specific banner when the payload is older than the
  app.
- Connection screen flips to fresh version + kernel data
  immediately on Replace payload, with a "rechecking…" spinner
  while the probe is in flight.
- OperationBar covers every in-flight op (uploads, downloads,
  FileSystem ops, Library actions).
- Engine lifecycle: stdin-EOF watcher prevents orphans on
  ungraceful exits, port-killer reaper cleans up pre-existing
  orphans, single-instance plugin keeps double-launch from
  killing the first instance's engine.
- CI: workflows on Node 24, coverage job green again on
  ubuntu-24.04 with rustup-resolved llvm-cov.

---

## 2.2.16 – 2.2.19

**Cross-mount move progress, payload DoS-safety, FS_OP slots**

- Cross-mount moves keep their speed/byte counter — buffer for
  `FS_OP_STATUS` JSON snapshot bumped to fit two maxed-out
  PS5-path strings.
- Payload caps `BEGIN_TX` manifest bodies at 256 MiB; oversize
  refused with `begin_tx_body_too_large` and the connection
  closed cleanly.
- `fs_op` slot allocation is strict first-fit; no eviction.
  Refuses new ops with a clear reason instead of silently blinding
  an in-flight op's progress poll.
- Library Move modal pre-flights the destination via debounced
  `FS_LIST_DIR`; warns inline on existing-path collisions.
- Engine error responses carry the full anyhow chain so the root
  cause reaches the client.
- `make run-client` fails fast on missing GTK / WebKit dev libs
  with a copy-pasteable apt / dnf / pacman command.

---

## 2.2.10 – 2.2.15

**Activity tab, OperationBar, internationalization**

- Activity tab: persistent record of the last 100 operations with
  start time, duration, outcome, bytes moved. "Running now" /
  "Recent" sections; Clear button.
- OperationBar (always-visible footer strip) shows in-flight ops
  across screens; click to expand per-op rows.
- Stop button on every long-running surface: FS bulk delete +
  paste, Library row download / delete / chmod / mount / unmount,
  uploads.
- PS5-internal copy/paste throughput: read+write overlap via a
  worker thread + double-buffered ring (16 MiB × 2). Throughput
  bounded by the slower device, not the sum.
- Live progress + Stop on Library Move via `FS_OP_STATUS` polling
  and `FS_OP_CANCEL`.
- Engine `/api/version` endpoint; cancelled `fs_copy` cleans the
  partial destination so retries have a clean slate.
- 18 languages: Activity tab, Settings keep-awake hint,
  OperationBar, Connection screen + StatusBar, sidebar nav, Upload
  drop zone — every visible string runs through `tr()`.

---

## 2.2.0 – 2.2.9

**Resume, in-app updates, broader firmware coverage**

- One build covers PS5 firmware 1.00 – 12.70. Core transfer,
  mount, and file features work on every supported firmware.
- In-app update check (Settings → Updates): polls GitHub once a
  day; archives land in Downloads — replace the app manually, no
  installer.
- Resume survives app restart: close mid-upload, reopen, pick up
  where you left off (24 h window).
- Folder uploads keep their name; destination preview shows the
  exact PS5 path as you type.
- Cross-platform six bundles: macOS arm64 + x64, Windows x64 +
  arm64, Linux x64 + arm64.
- Payload no longer crashes when a client disconnects mid-transfer
  (SIGPIPE ignored).
- Multi-GiB single-file uploads stream a single shard-sized buffer
  instead of memory-mapping; peak RAM bounded by shard size.
- Folder excludes (`.DS_Store`, `Thumbs.db`, `*.esbak`, `.git/**`).
- Image uploads can mount on completion via the PS5 kernel's LVD
  backend.
- Engine sidecar restarts cleanly when the prior child is
  unresponsive.
- Real cancel + live progress for PS5-internal copy / move.
- Better humanized error messages on Upload and Volumes screens.

---

## 2.1 and earlier

**Direct-write transfer pipeline, single-file resume, FTX2**

- Single-file transfer: direct-write to `.ps5up2-tmp` sibling;
  atomic rename on COMMIT — no spool overhead.
- Multi-file transfer: manifest JSON + binary search per shard;
  packed-shard worker pool absorbs transient I/O hiccups.
- BLAKE3 per-shard verification.
- Reconcile: size + hash compare for resume.
- FTX2 binary protocol with a 28-byte LE frame header
  (magic / version / type / flags / body_len / trace_id), plus
  86 frame types covering Tx lifecycle, FS ops, mount, app
  register / unregister / launch, hardware, pkg install.
