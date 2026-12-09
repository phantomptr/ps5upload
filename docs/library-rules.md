# Library rules

How PS5Upload reads a game library from a drive or a share. Two readers follow these rules:

- **the app** (desktop, phone, web): `engine/crates/ps5upload-engine/src/collection/`
- **the PS5 page** (Minion): the helper's scan `payload/smb/smbd_library.c` + `payload/src/pkg_info.c`,
  grouped by `client/src/console/library/group.ts`

Both are checked against the same cases in `tests/library-cases/` (see the end). When a rule
changes, change it here, in both readers, and add a case.

## What an item is

| Item | What it is | Its type |
| --- | --- | --- |
| Package (`.pkg`) | PS4 `\x7FCNT`, PS5 `\x7FFIH`, PS5 patch `\x7FLIH` | PS4: PARAM.SFO `CATEGORY` (`gd` game, `gp` update, `ac` DLC). PS5: the header (patch flags = update, content type 0x21 = DLC, else game). A PS5 patch package (`\x7FLIH`) is always an update. |
| Folder dump | a folder holding `sce_sys/param.json` or `sce_sys/param.sfo` | from its param file, as a package. A param with no category is a game. |
| Backport folder | a folder dump that also holds `fakelib/` | as a folder dump, and marked backport (PS5 page) |
| Disk image | `.exfat`, `.ffpkg`, `.ffpfs`, `.ffpfsc` | named by its own `sce_sys/param.json` when it can be read |
| Archive | `.zip`, `.7z`, `.rar` | never read: no type, no version |

- A split archive is one item, listed by its first volume, as large as all its volumes:
  `x.part1.rar` + `x.part2.rar`…; `x.rar` + `x.r00`…; `x.7z.001` + `x.7z.002`…; `x.zip.001`….
- An item's title id: its own (param file or header), else the one in its content id.

## Which folders are walked

- Every folder from the root down, **twelve** folders deep. A folder deeper than that is passed over
  and the scan says so (app: the log; PS5 page: the result is marked incomplete, "depth").
- Never walked: names starting with `.`; names starting with `$`; `System Volume Information`,
  `@eaDir`, `#recycle`, `#snapshot`, `lost+found`, `Thumbs`. A game deleted into a NAS recycle
  bin is not another copy.
- On the console's own drives (PS5 page): the helper's `/data/ps5upload`, and on an extended drive
  `<drive>/user` and `<drive>/ps5upload/restore`. `/mnt/ext1/user/app/<id>/app.pkg` is the
  installed game itself, not a copy (#1096).
- A folder dump is game data: its folders (`sce_sys/`, `fakelib/`, …) are not walked. The files
  directly beside its `sce_sys/` **are** listed when they are packages, images or archives (#1001: a
  backport folder holds the overlay and the backported update package next to it).
- Links are not followed on a local disk (this computer's, or the console's drives). On a share the server decides; an entry the
  server reports as neither a file nor a folder is passed over (PS5 page: logged).

## How parts group into one game

One game per title id (four letters and five digits, `CUSA12345`, `PPSA01234`):

1. the item's own title id;
2. else one in its file or folder name (a dump `app/CUSA16746` whose param names none, #1096; an
   image `PPSA01234 Game.exfat`; an archive `Game [PPSA01234].7z`);
3. else the first one in the folders it is kept in (`Astro Bot [PPSA01234]/Astro Bot.7z`).

A title id in a name is found in any case and is upper-cased; it must not touch another letter or
digit (`xCUSA00900`, `CUSA009001` are not ids), while `-` and `_` part words, so the id in a
content-id file name (`EP0001-CUSA03333_00-GAME.rar`) is found.

An item with no title id anywhere: the PS5 page shows it as a game of its own, grouped by its name;
the app's Collection leaves it out (the Collection is keyed by title id).

## Copies and duplicates

A game's copies are its full copies of one release. More than one is a duplicate, and every copy
of a release but the largest is what "Remove extra copies" offers.

- An update or a DLC is **never** a copy, wherever it is kept (a backport folder whose param says
  update is an update).
- A package or folder at a **different version** of the same content id is never a copy of it (a
  whole backport build 1.0.301 beside the game's 1.0.300, #1093). Copies are counted per content id,
  then per version.
- An **archive under a quarter** of the game's largest non-archive copy is never a copy (a small
  "ALL DLC" zip beside a 205 GB game, #1093). A packed whole game is one.
- A copy that names no version joins the largest version of its content id; one that names no
  content id (an archive, a folder whose param names none) joins the largest set. A missed
  duplicate costs more than a spurious one.
- The app: a package that was read and named no type (cut short, the connection dropped) is no copy.

## Limits and what cannot be read

- PS5 page: at most 20000 entries looked at in each root of a share (100000 in each of the console's
  own drives), 5000 in one folder, 5000 items (or a 4 MiB result), 10 minutes. Hitting a limit keeps
  what was found, marks the result incomplete and says so in the helper's log.
- PS5 page: each folder at the top of a root gets its own share of the root's entries (an even part
  of what is left; what one does not use goes to the next), so one huge folder (an emulator's or a
  mod tool's files) never uses the whole root. A folder that uses its share without a game found in
  it is passed over, said in the log, and does not mark the result incomplete; one that held a game
  does (#1096).
- A folder that cannot be listed is passed over (PS5 page: logged; app: what the last scan found
  there is kept). If the share itself goes away (dropped, timed out, signed out), the PS5 page
  abandons the scan and keeps the last result.
- A package that will not open: the PS5 page leaves it out and logs why; the app lists it as "not
  known yet" (no type, never a copy) and reads it again next scan.

## Known differences

- **Folder sizes.** The app counts a folder dump's size; the PS5 page's scan lists it as 0 (sized on
  demand), so the quarter rule for archives only compares against packages and images there.
- **PS4 versions.** The app takes the higher of PARAM.SFO `APP_VER` and `VERSION`; the PS5 page
  takes `APP_VER`.
- **Split packages** (`game_0.pkg`, `game_1.pkg`, …): the app joins them into one item; the PS5 page
  lists the first part only.
- **The root itself** as a folder dump: the PS5 page lists it; the app looks only below the root.
- **Save data.** A folder whose `sce_sys/param.sfo` says `CATEGORY` `sd` (a save tool's export) is
  no game on the PS5 page: not listed and not walked into (#1096). The app does not check this yet.

## The shared cases

`tests/library-cases/*.json`, one layout each, run by:

- `cargo test -p ps5upload-engine --lib collection::cases` (the app's reader and grouping),
- `make test-payload` (`payload/tests/library_cases_selftest.c`, the PS5 page's scan),
- `npx vitest run src/console/library/cases.test.ts` in `client/` (the PS5 page's grouping, from
  the case's items).

A case:

```json
{
  "about": "what it shows, and the report it came from",
  "files": [
    { "path": "Game/x.pkg", "size": 8000000,
      "pkg": { "platform": "ps4|ps5", "type": "game|update|dlc", "title": "…", "title_id": "CUSA00001",
               "content_id": "UP0001-CUSA00001_00-GAME000000000000", "version": "01.00" } },
    { "path": "app/CUSA00001/sce_sys/param.sfo", "param": { "category": "gd", "title_id": "…" } },
    { "path": "Game/x.zip", "size": 1000 }
  ],
  "items": [ { "path": "…", "kind": "pkg|folder|image|archive", "type": "game|update|dlc|null",
               "title_id": "…", "version": "…", "backport": false, "size": 0 } ],
  "games": [ { "id": "CUSA00001", "parts": ["…"], "copies": 1, "duplicate": false } ],
  "skip": { "engine|payload|minion": "why this runner cannot check it" }
}
```

Each runner builds minimal packages and param files from `pkg` / `param` (a PS5 update is a patch
package) and pads files to `size`; sizes are scaled down, only their ratios matter. `items` are
what the PS5 page's scan lists (`title_id` is the item's own, `""` for an archive; `backport` and
`size` are checked when given); `games` are the grouped result (`name` instead of `id` for a game
grouped by name). `skip` on a case or a game leaves it out for that runner, with the reason printed.
