fn main() -> std::io::Result<()> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    for (path, content) in [
        (
            "../application/src/generated/protocol.ts",
            amarcode_protocol::typescript_bindings(),
        ),
        (
            "../amarbot/pion/daemon/protocol/types.gen.go",
            amarcode_protocol::go_bindings(),
        ),
    ] {
        let output = root.join(path);
        if let Some(parent) = output.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&output, content)?;
        println!("generated {}", output.display());
    }
    Ok(())
}
