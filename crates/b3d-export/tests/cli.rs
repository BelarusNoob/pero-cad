use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

fn run(path: &Path, json: &[u8]) -> Output {
    let mut process = Command::new(env!("CARGO_BIN_EXE_pero-b3d-export"))
        .arg(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process.stdin.take().unwrap().write_all(json).unwrap();
    process.wait_with_output().unwrap()
}

#[test]
fn writes_a_new_revision_and_rejects_invalid_input_without_a_file() {
    let folder = tempfile::tempdir().unwrap();
    let invalid = folder.path().join("invalid.b3d");
    let rejected = run(&invalid, b"{}");
    assert!(!rejected.status.success());
    assert!(!invalid.exists());

    let output = folder.path().join("панель.b3d");
    let fixture = include_bytes!("../fixtures/panel.json");
    let result = run(&output, fixture);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(result.stdout.is_empty());
    let file = fs::read(&output).unwrap();
    assert!(file.starts_with(b"BZ85"));

    let retry = run(&output, fixture);
    assert!(!retry.status.success());
    assert_eq!(fs::read(&output).unwrap(), file);
    assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
}
