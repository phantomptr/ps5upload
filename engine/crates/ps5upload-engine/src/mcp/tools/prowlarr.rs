//! Prowlarr: search the indexers, grab a release into Prowlarr's download client, and see what
//! the watch folder has for the PS5. Setting up the connection (URL, API key) belongs in the app.

use serde_json::json;

use super::route::{flag, route, text, whole};
use super::{object, Kind, ToolDef};

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "prowlarr_settings",
            title: "Prowlarr settings and status",
            description: "The saved Prowlarr settings (URL, watch folder, console, minimum \
                          seeders) and whether the connection and the watcher are up. Never the \
                          API key: `has_api_key` says whether one is saved.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/prowlarr/settings", done: "The Prowlarr settings."),
        },
        ToolDef {
            name: "prowlarr_test",
            title: "Test the Prowlarr connection",
            description: "Asks Prowlarr for its version, indexers and download clients, each \
                          with the category it saves into (so the watch folder can be set to \
                          that category's folder), and lists what would keep a grab from \
                          landing there.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/test",
                done: "Prowlarr answered.",
            ),
        },
        ToolDef {
            name: "prowlarr_search",
            title: "Search Prowlarr",
            description: "Searches every indexer Prowlarr has. `categories` and `indexers` are \
                          comma-separated ids (1000 Console, 1080 Console/PS3, 1180 Console/PS4; \
                          ids come from prowlarr_test). Results are sorted by seeders and name \
                          no links that carry the API key.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "query": text("What to search for."),
                    "categories": text("Comma-separated category ids to keep to; left out, all."),
                    "indexers": text("Comma-separated indexer ids to keep to; left out, all enabled."),
                    "limit": whole("How many results to show, 1 to 300 (default 100)."),
                    "offset": whole("Where to start in the sorted results (default 0)."),
                }),
                &["query"],
            ),
            run: route!(path: "/api/prowlarr/search", done: "The search results."),
        },
        ToolDef {
            name: "prowlarr_grab",
            title: "Grab a Prowlarr release",
            description: "Sends one release from prowlarr_search to Prowlarr's download client. \
                          It then downloads into the category's folder and shows up in the \
                          imports list when it finishes. Pass the release's indexer_id, guid \
                          and title exactly as the search returned them.",
            kind: Kind::Write { idempotent: false },
            schema: object(
                json!({
                    "indexer_id": whole("The release's indexer_id from prowlarr_search."),
                    "guid": text("The release's guid from prowlarr_search."),
                    "title": text("The release's title, so an expired search can be repeated once."),
                    "indexer": text("The release's indexer name, for the waiting list."),
                    "size": whole("The release's size in bytes, for the waiting list."),
                    "protocol": text("The release's protocol (torrent or usenet)."),
                }),
                &["indexer_id", "guid"],
            ),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/grab",
                done: "Sent to Prowlarr's download client.",
            ),
        },
        ToolDef {
            name: "prowlarr_imports",
            title: "Prowlarr watch-folder imports",
            description: "What has appeared in the watch folder: each finished download as one \
                          item per .pkg (base, update, DLC) with the game information read from \
                          the package (title, title id, version, platform), archive, other file \
                          or folder, with its status (ready, queued, done, failed, ignored, \
                          extracting, extracted), console and queue item; plus `grabs`, the \
                          releases sent to Prowlarr's download client that no import has \
                          followed yet. Archives are unpacked by themselves and what they held \
                          shows as separate items.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/prowlarr/imports", done: "The imports."),
        },
        ToolDef {
            name: "prowlarr_scan",
            title: "Scan the Prowlarr watch folder now",
            description: "Looks at the watch folder now instead of waiting for the next pass; \
                          finished items that wait as ready stay ready, and those the settings \
                          say to auto-install are queued. Answers the imports list.",
            kind: Kind::Write { idempotent: true },
            schema: object(json!({}), &[]),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/imports/scan",
                done: "The watch folder was scanned.",
            ),
        },
        ToolDef {
            name: "prowlarr_run_import",
            title: "Install or send a Prowlarr import",
            description: "Queues one ready import: a .pkg is installed on `console` (left out: \
                          the default console), other content is uploaded to `dest` (left out: \
                          the upload destination setting). An archive that failed to unpack is \
                          unpacked again; other archives unpack by themselves.",
            kind: Kind::Write { idempotent: false },
            schema: object(
                json!({
                    "id": text("The import's id from prowlarr_imports."),
                    "console": text("The console's address for this run; left out, the default console."),
                    "dest": text("A folder on the console for an upload; left out, the upload destination setting."),
                    "password": text("For retrying a failed archive unpack: a RAR password."),
                }),
                &["id"],
            ),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/imports/{id}/run",
                done: "Queued for the PS5.",
            ),
        },
        ToolDef {
            name: "prowlarr_cleanup_unpacked",
            title: "Delete unpacked archive copies",
            description: "Deletes the .extracted folders of unpacked archives once their \
                          packages are all finished, freeing disk space. Archive files and the \
                          downloads themselves stay. Deleting cannot be undone: ask the user \
                          before calling it.",
            kind: Kind::Destructive { idempotent: true },
            schema: object(json!({}), &[]),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/cleanup",
                done: "The unpacked copies were deleted.",
            ),
        },
        ToolDef {
            name: "prowlarr_remove_import",
            title: "Forget or delete a Prowlarr import",
            description: "Removes one import from the list. With `delete_files: true` its file \
                          or folder inside the watch folder is deleted too, and for an unpacked \
                          archive its .extracted copy and the items from it. A queued or \
                          unpacking item cannot be removed. Deleting files cannot be undone: \
                          ask the user before setting delete_files.",
            kind: Kind::Destructive { idempotent: true },
            schema: object(
                json!({
                    "id": text("The import's id from prowlarr_imports."),
                    "delete_files": flag("Also delete the file or folder from the watch folder."),
                }),
                &["id"],
            ),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/imports/{id}/remove",
                done: "The import was removed.",
            ),
        },
    ]
}
