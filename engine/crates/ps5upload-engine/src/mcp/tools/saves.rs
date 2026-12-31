//! Game saves: `saves_list`, `saves_backups_list`, `saves_sync_state`, `saves_sync_games`,
//! `saves_backup_now`, `saves_restore`, `saves_restore_to_console`. Backups are kept by the engine, on its computer.

use serde_json::json;

use super::files::{op_id_argument, wait_argument, OWN_OP_ID};
use super::route::{route, text, whole};
use super::{console_optional, console_required, object, Kind, ToolDef};

const USER_ID: &str = "The console user's `user_id`, from saves_list.";

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "saves_list",
            title: "Saves on a console",
            description: "The game saves on a console: `title_id`, `user_id`, `path`, `size` and \
                          `kind` of each.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": console_optional(),
                    "user_id": whole("Only this user's saves. Left out or 0, every user's."),
                }),
                &[],
            ),
            run: route!(path: "/api/ps5/saves/list", done: "The saves on the console."),
        },
        ToolDef {
            name: "saves_backups_list",
            title: "Save backups of a game",
            description: "The backups this engine keeps of one game's saves, newest first, with \
                          the id of the PS5 each was made on (`made_on`, when known). Nothing \
                          here touches a console.",
            kind: Kind::Read,
            schema: object(
                json!({ "title_id": text("The title's id, like PPSA01234.") }),
                &["title_id"],
            ),
            run: route!(path: "/api/save-backup/list", done: "The game's backups."),
        },
        ToolDef {
            name: "saves_sync_state",
            title: "Save sync between two consoles",
            description: "Save sync as the engine keeps it: each pair (a user on one console and \
                          a user on another), what was kept of each save at its last copy, the \
                          copies suggested after a game closed, and the last error per save. \
                          Nothing here touches a console.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/save-sync", done: "Save sync's pairs and suggestions."),
        },
        ToolDef {
            name: "saves_sync_games",
            title: "Saves kept in step between two consoles",
            description: "Each save the user keeps in step automatically between two consoles, \
                          and where it stands: `state` in_step, waiting (for the console in \
                          `side`, `reason` offline/settling/running/queued/error, or no_save: \
                          no save of the game for the user there yet, until the user's one-time \
                          first copy or the game's own first save; `detail` says why a first copy \
                          can't be made), conflict (both changed: the user picks; `kept` names \
                          the backups of both) or cant_sync (`reason` ps4/refused/failed, \
                          `detail` in words), \
                          with the last copy (`copied_ms`, `copied_direction`). Nothing here \
                          touches a console.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/save-sync/games", done: "The saves kept in step."),
        },
        ToolDef {
            name: "saves_backup_now",
            title: "Back up a save",
            description: "Backs up one user's save of a game now, to the engine's computer. When \
                          that game is running it may be saving, so by default nothing is copied \
                          yet: `backed_up` is false, `running` names the game and `queued` is \
                          true. There is then NO backup until the user closes the game and the \
                          engine has made it: tell them so, never that the save is backed up. \
                          `while_running` \"now\" copies it at once, only if they ask. It can \
                          take a while: past `wait_s` this answers with an op_id for \
                          files_op_status.",
            kind: Kind::Write { idempotent: false },
            schema: object(
                json!({
                    "console": console_required(),
                    "title_id": text("The title's id, like PPSA01234."),
                    "user_id": whole(USER_ID),
                    "while_running": {
                        "type": "string",
                        "enum": ["later", "now", "ask"],
                        "description": "When the game is running: `later` (the default) backs the \
                                        save up once it is closed, `now` copies it at once, `ask` \
                                        only says that it runs.",
                    },
                    "op_id": op_id_argument(OWN_OP_ID),
                    "wait_s": wait_argument(),
                }),
                &["console", "title_id", "user_id"],
            ),
            run: route!(
                method: "POST",
                path: "/api/save-backup/now",
                long: true,
                defaults: &[("while_running", "later")],
                done: "Backed up only if `backed_up` is true. If it is false there is no backup \
                       yet; with `queued` it is made after the game in `running` is closed.",
            ),
        },
        ToolDef {
            name: "saves_restore",
            title: "Restore a save backup",
            description: "Puts a backup back on a console, replacing that save as it is now. The \
                          game must not be running. Confirm with the user first. It can take a \
                          while: past `wait_s` this answers with an op_id for files_op_status.",
            kind: Kind::Destructive { idempotent: false },
            schema: object(
                json!({
                    "console": console_required(),
                    "title_id": text("The title's id, like PPSA01234."),
                    "file": text("The backup's file, as saves_backups_list shows it."),
                    "save_path": text("The save's `path` on the console, from saves_list."),
                    "user_id": whole(USER_ID),
                    "op_id": op_id_argument(OWN_OP_ID),
                    "wait_s": wait_argument(),
                }),
                &["console", "title_id", "file", "save_path", "user_id"],
            ),
            run: route!(
                method: "POST",
                path: "/api/save-backup/restore",
                long: true,
                done: "Restored the save.",
            ),
        },
        ToolDef {
            name: "saves_restore_to_console",
            title: "Restore a save backup from another PS5",
            description: "Puts a backup that was made on another PS5 (which can be off) into a \
                          user's save of the game on this one, as theirs. PS5 saves only; the \
                          game must not be running. The PS5 opens the backup first, away from \
                          the saves: if it can't, which may happen when the two PS5s have \
                          different firmware, the backup's copy for other PS5s is used, and \
                          without one nothing is changed. The save there now is backed \
                          up first. Even then a game may not accept a save from another \
                          firmware: say so, and confirm with the user first. It can take a \
                          while: past `wait_s` this answers with an op_id for files_op_status.",
            kind: Kind::Destructive { idempotent: false },
            schema: object(
                json!({
                    "console": console_required(),
                    "title_id": text("The title's id, like PPSA01234."),
                    "file": text("The backup's file, as saves_backups_list shows it."),
                    "to_user": whole("The `user_id` on this console who gets the save."),
                    "server": super::route::flag("The backup is on the network share, not in the backup folder."),
                    "op_id": op_id_argument(OWN_OP_ID),
                    "wait_s": wait_argument(),
                }),
                &["console", "title_id", "file", "to_user"],
            ),
            run: route!(
                method: "POST",
                path: "/api/save-backup/restore-to-console",
                long: true,
                done: "Restored the save.",
            ),
        },
        ToolDef {
            name: "trophies_account_check",
            title: "Trophy files with an old account ID",
            description: "Which of a console user's trophy files (TRPTITLE.DAT) still name \
                          another account ID than theirs, as after an offline activation that \
                          changed it: each file's `path`, `state` (would_change, already, \
                          other_user, bad_hash, unknown_format) and the id it holds (`from`). \
                          Changes nothing; the Accounts screen's Repair trophies applies it.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": console_required(),
                    "uid": whole("The console user's id (`uid` from /api/profile/info)."),
                    "slot": whole("The account slot that goes with the user: its account ID is the one the files should name."),
                    "old": text("Only files naming this account ID (\"0x\" and 16 hex digits). Left out: any other ID."),
                }),
                &["console", "uid", "slot"],
            ),
            run: route!(
                method: "POST",
                path: "/api/profile/trophies/check",
                done: "What the trophy fix would change.",
            ),
        },
    ]
}
