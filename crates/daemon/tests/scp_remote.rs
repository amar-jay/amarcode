//! `amarcoded scp` against a real `--local` daemon: uploads, recursive
//! downloads, the last-session shortcut, and authentication of `/files`.
use std::{
    path::Path,
    process::{Child, Command, Output, Stdio},
    time::Duration,
};

const TOKEN: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

fn private(path: &Path, contents: &str) {
    std::fs::write(path, contents).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

struct Cleanup(Child);
impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn scp(root: &Path, args: &[&str]) -> Output {
    let home = root.join("home");
    Command::new(env!("CARGO_BIN_EXE_amarcode-daemon"))
        .arg("scp")
        .args(args)
        .env("HOME", &home)
        // Windows home resolution uses USERPROFILE; dirs ignores HOME there.
        .env("USERPROFILE", &home)
        .env("AMARCODE_SSH_SESSION_FILE", root.join("ssh-session.json"))
        .env_remove("AMARCODE_WS_TOKEN_FILE")
        .stdin(Stdio::null())
        .output()
        .unwrap()
}

#[tokio::test]
async fn copies_files_both_ways_over_the_authenticated_files_route() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    private(&root.join("access-token"), TOKEN);
    std::fs::create_dir(root.join("home")).unwrap();
    let reservation = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reservation.local_addr().unwrap();
    drop(reservation);
    let home = root.join("home");
    let _daemon = Cleanup(
        Command::new(env!("CARGO_BIN_EXE_amarcode-daemon"))
            .arg(format!("--local={address}"))
            .env("AMARCODE_REMOTE_ROOT", root)
            .env("AMARCODE_ACP_REGISTRY_SOURCE", "")
            .env("HOME", &home)
            // Windows home resolution uses USERPROFILE; dirs ignores HOME there.
            .env("USERPROFILE", &home)
            .env_remove("AMARCODE_APPDIR")
            .env_remove("AMARCODE_STORE_PATH")
            .env_remove("AMARCODE_WS_TOKEN_FILE")
            .env_remove("AMARCODE_WS_TLS_CERT")
            .env_remove("AMARCODE_WS_TLS_KEY")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    tokio::time::timeout(Duration::from_secs(10), async {
        while tokio::net::TcpStream::connect(address).await.is_err() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("daemon listening");

    // `/files` requires the access token like every other route.
    let error = tokio_tungstenite::connect_async(format!("ws://{address}/files"))
        .await
        .unwrap_err();
    assert!(
        matches!(error, tokio_tungstenite::tungstenite::Error::Http(response) if response.status() == 401)
    );

    let url = format!("ws://{address}/rpc");
    let token_file = root.join("access-token");
    let token_file = token_file.to_str().unwrap();
    let local = root.join("local");
    std::fs::create_dir_all(local.join("project/src")).unwrap();
    std::fs::write(local.join("notes.txt"), "hello daemon").unwrap();
    std::fs::write(local.join("project/src/main.rs"), "fn main() {}").unwrap();
    let remote = root.join("remote");
    std::fs::create_dir(&remote).unwrap();

    // Upload a file into a directory, giving the URL and token explicitly.
    let output = scp(
        root,
        &[
            "--url",
            &url,
            "--token-file",
            token_file,
            local.join("notes.txt").to_str().unwrap(),
            &format!(":{}", remote.display()),
        ],
    );
    assert!(output.status.success(), "{output:?}");
    assert_eq!(
        std::fs::read_to_string(remote.join("notes.txt")).unwrap(),
        "hello daemon"
    );

    // A directory needs -r; then it is copied whole. The saved session is reused,
    // and relative remote paths start at the daemon user's home.
    let project = local.join("project");
    let output = scp(root, &[project.to_str().unwrap(), ":"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("use -r"));
    let output = scp(root, &["-r", project.to_str().unwrap(), ":"]);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(
        std::fs::read_to_string(root.join("home/project/src/main.rs")).unwrap(),
        "fn main() {}"
    );

    // Download it back under a new name.
    let back = root.join("back");
    let output = scp(root, &["-r", ":project", back.to_str().unwrap()]);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(
        std::fs::read_to_string(back.join("src/main.rs")).unwrap(),
        "fn main() {}"
    );

    // Several sources go into an existing directory, and only there.
    let output = scp(
        root,
        &[
            ":project/src/main.rs",
            &format!(":{}", remote.join("notes.txt").display()),
            back.to_str().unwrap(),
        ],
    );
    assert!(output.status.success(), "{output:?}");
    assert!(back.join("main.rs").is_file() && back.join("notes.txt").is_file());
    let output = scp(
        root,
        &[
            ":project/src/main.rs",
            ":project/src/main.rs",
            root.join("nowhere").to_str().unwrap(),
        ],
    );
    assert!(!output.status.success());

    // A wrong token is rejected and nothing is written.
    let wrong = root.join("wrong-token");
    private(&wrong, &"d".repeat(64));
    let output = scp(
        root,
        &[
            "--url",
            &url,
            "--token-file",
            wrong.to_str().unwrap(),
            local.join("notes.txt").to_str().unwrap(),
            ":elsewhere.txt",
        ],
    );
    assert!(!output.status.success());
    assert!(!root.join("home/elsewhere.txt").exists());
}
