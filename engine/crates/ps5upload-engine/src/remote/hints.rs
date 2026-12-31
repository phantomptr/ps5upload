//! Plain-language hints for the errors a person setting up a server actually meets.

pub fn hint_for(error: &str) -> Option<&'static str> {
    let e = error.to_ascii_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| e.contains(n));
    // The hints below are about a server of one's own: its share, its certificate, its network.
    if of_a_cloud_drive(error) {
        return has(&["can't reach", "took too long", "connection broke"])
            .then_some("Check this computer's internet connection.");
    }
    // A reply code stands alone: "522 SSL ..." is one, the port in "port 52233" is not.
    let has_code = |code: &str| {
        e.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|w| w == code)
    };
    if has(&["0xc0000072", "account_disabled", "account disabled"]) {
        Some("The share's Guest account is disabled. Enable it on the server, or sign in with a user and password.")
    } else if has(&["0xc00000cc", "bad_network_name", "bad network name"]) {
        Some("The share is the first folder name only, for example Media in \\\\nas\\Media\\Games; folders inside it go in Start folder. List shares shows the names this server offers.")
    } else if has(&["0xc000015b", "logon_type_not_granted", "logon type"]) {
        Some("The server does not allow this account to sign in over the network. Check its network logon policy.")
    } else if has(&[
        "0xc0000022",
        "access denied",
        "access_denied",
        "accessdenied",
    ]) {
        Some("Access denied. Check the share's permissions and the folder's security permissions for this user.")
    } else if has(&["session reuse", "ssl_reuse"])
        || (has_code("522") && !has(&["port 522", ":522"]))
    {
        Some("The FTP server requires TLS session reuse and refused it. Set require_ssl_reuse=NO on the server, or use SFTP.")
    } else if has(&["signing"]) {
        Some("The server requires SMB signing, which a guest cannot use. Sign in with a user and password.")
    } else if has(&["certificate", "tls", "handshake"]) {
        Some("The server's TLS certificate was not accepted. For a NAS with a self-signed certificate over WebDAV, turn on \"Accept a self-signed certificate\".")
    } else if has(&["propfind", "not a webdav"]) {
        Some("Put the server's WebDAV root in Start folder, e.g. /remote.php/dav/files/USER for Nextcloud or /dav for Alist, and check the port.")
    } else if has(&["mount service wasn't found"]) {
        Some("Port is the NFS port, usually 2049. The server's portmapper (port 111) says where its mount service is: check that it runs and that the server's firewall lets port 111 and the mount service's port through.")
    } else if has(&["doesn't serve nfs"]) {
        Some("Port is the NFS port, usually 2049.")
    } else if has(&[
        "refused",
        "timed out",
        "timeout",
        "unreachable",
        "no route",
        "can't reach",
        "failed to lookup",
        "resolve",
    ]) {
        Some("Check the server is on and this computer is on the same network.")
    } else {
        None
    }
}

/// The hint for `e`. A cloud drive's own refusals say what to do themselves.
pub(crate) fn hint_of(e: &super::RemoteError) -> Option<&'static str> {
    match e {
        super::RemoteError::Cloud { .. } => None,
        _ => hint_for(&e.to_string()),
    }
}

/// Whether these are a cloud drive's words (remote/cloud): they begin with its name, or say that
/// it was not reached. A server that is merely called like one has its port or a path after the
/// name.
fn of_a_cloud_drive(error: &str) -> bool {
    let said = error.strip_prefix("Can't reach ").unwrap_or(error);
    super::cloud::Service::ALL.iter().any(|service| {
        said.strip_prefix(service.name()).is_some_and(|rest| {
            rest.is_empty() || [" ", ": ", "'s "].iter().any(|s| rest.starts_with(s))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_status_codes_become_plain_hints() {
        assert!(hint_for("STATUS_ACCOUNT_DISABLED (0xC0000072)")
            .unwrap()
            .contains("Guest account"));
        assert!(hint_for("status 0xc000015b")
            .unwrap()
            .contains("network logon"));
        assert!(hint_for("access denied 0xC0000022")
            .unwrap()
            .contains("permissions"));
        assert!(hint_for("STATUS_BAD_NETWORK_NAME during tree connect")
            .unwrap()
            .contains("first folder name only"));
        assert!(hint_for("the server requires signing")
            .unwrap()
            .contains("signing"));
        assert!(hint_for("connection refused")
            .unwrap()
            .contains("same network"));
        assert!(hint_for("Can't reach 10.0.0.5:445: timed out")
            .unwrap()
            .contains("same network"));
        assert!(hint_for("invalid peer certificate")
            .unwrap()
            .contains("certificate"));
        assert!(
            hint_for("522 SSL connection failed: session reuse required")
                .unwrap()
                .contains("session reuse")
        );
        assert!(hint_for("FTP: 522 data connection refused")
            .unwrap()
            .contains("session reuse"));
        assert_eq!(hint_for("something else"), None);
    }

    /// The words of the cloud drives (remote/cloud), which name the service first.
    #[test]
    fn a_cloud_drive_gets_no_advice_about_a_server_of_ones_own() {
        for said in [
            "Google Drive refused the request (HTTP 400)",
            "Baidu Pan: the request was refused (error 2)",
            "OneDrive has a problem right now (HTTP 522)",
            "Dropbox: the request was refused (HTTP 409)",
            "Google Drive: reading tls-timeout.pkg failed (HTTP 500)",
            "Google Drive: the secure connection failed",
            "Baidu Pan's limit for your app is reached. Baidu allows an app without a review 10 \
             requests per hour: try again in an hour",
            "OneDrive refused the request (HTTP 400)",
        ] {
            assert_eq!(hint_for(said), None, "{said}");
        }
        for said in [
            "Can't reach Google Drive",
            "OneDrive took too long to answer",
            "Baidu Pan: the connection broke",
        ] {
            assert_eq!(
                hint_for(said),
                Some("Check this computer's internet connection."),
                "{said}"
            );
        }
        // A server of one's own that is named like one keeps the advice for servers.
        for said in [
            "Can't reach Dropbox:445: timed out",
            "Can't reach onedrive.local:21: connection refused",
            "Can't reach 10.0.0.5:445: timed out opening \\\\nas\\OneDrive",
        ] {
            assert!(hint_for(said).unwrap().contains("same network"), "{said}");
        }
        assert!(hint_for("access denied opening /Dropbox/Games")
            .unwrap()
            .contains("permissions"));
    }

    #[test]
    fn a_port_that_starts_with_522_is_not_the_ftp_code() {
        for port in ["522", "5222", "52233"] {
            let hint = hint_for(&format!(
                "NFS: the server's mount service wasn't found. the portmapper at port {port} didn't answer"
            ));
            assert!(hint.unwrap().contains("port 111"), "{port}");
            let hint = hint_for(&format!("Can't reach 10.0.0.5:{port}: timed out"));
            assert!(hint.unwrap().contains("same network"), "{port}");
        }
    }
}
