//! Prowlarr: search the indexers, grab a release into Prowlarr's download client, and see what
//! the watch folder has for the PS5. Setting up the connection (URL, API key) belongs in the app.

use serde_json::json;

use super::route::{route, text, whole};
use super::{object, Kind, ToolDef};

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "prowlarr_settings",
            title: "Prowlarr settings and status",
            description: "The saved Prowlarr settings (URL, watch folders, minimum seeders) and \
                          whether the connection and the watcher are up. Never the API key: \
                          `has_api_key` says whether one is saved.",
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
            description: "What has appeared in the watch folders: each finished download as one \
                          item per .pkg (base, update, DLC) with the game information read from \
                          the package (title, title id, version, platform), archive, other file \
                          or folder, with its status (ready, failed, extracting, extracted), \
                          plus `grabs` sent to Prowlarr's download client that no import has \
                          followed yet. Nothing is installed, uploaded or unpacked by itself: \
                          packages, files and folders go through Upload & Install or Workshop \
                          in the app; archives wait for prowlarr_run_import.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/prowlarr/imports", done: "The imports."),
        },
        ToolDef {
            name: "prowlarr_scan",
            title: "Scan the Prowlarr watch folders now",
            description: "Looks at the watch folders now instead of waiting for the next pass; \
                          finished items are recorded as ready. Answers the imports list.",
            kind: Kind::Write { idempotent: true },
            schema: object(json!({}), &[]),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/imports/scan",
                done: "The watch folders were scanned.",
            ),
        },
        ToolDef {
            name: "prowlarr_run_import",
            title: "Unpack a Prowlarr archive",
            description: "Unpacks one archive import (ready, or failed to try again), with \
                          `password` when the RAR is encrypted. Packages, files and folders are \
                          not installed or uploaded from here: the app hands them to Upload & \
                          Install or Workshop.",
            kind: Kind::Write { idempotent: false },
            schema: object(
                json!({
                    "id": text("The import's id from prowlarr_imports."),
                    "password": text("A RAR password, when the archive is protected."),
                }),
                &["id"],
            ),
            run: route!(
                method: "POST",
                path: "/api/prowlarr/imports/{id}/run",
                done: "The archive was unpacked.",
            ),
        },
    ]
}
