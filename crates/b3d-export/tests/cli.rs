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
fn accepts_source_metadata_but_keeps_strict_validation() {
    let folder = tempfile::tempdir().unwrap();
    let mut scene: serde_json::Value =
        serde_json::from_slice(include_bytes!("../fixtures/panel.json")).unwrap();
    scene["materials"][0]["sourceMaterialId"] = "wood:base-16".into();
    scene["panels"][0]["sourcePartNumber"] = "Б-014".into();
    let write = |name: &str, data: &serde_json::Value| {
        run(
            &folder.path().join(name),
            &serde_json::to_vec(data).unwrap(),
        )
    };
    let result = write("restored.b3d", &scene);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    for (field, invalid) in [
        ("sourcePartNumber", ""),
        ("sourcePartNumber", "bad\nnumber"),
        ("sourcePartNumber", "Б-\u{200B}014"),
        ("sourcePartNumber", "A\u{2028}7"),
        ("sourcePartNumber", "A\u{E0020}7"),
        ("unknown", "not a known field"),
    ] {
        let mut bad = scene.clone();
        bad["panels"][0][field] = invalid.into();
        assert!(!write("invalid.b3d", &bad).status.success());
        assert!(!folder.path().join("invalid.b3d").exists());
    }
    scene["materials"][0]["sourceMaterialId"] = "id with spaces".into();
    assert!(!write("invalid.b3d", &scene).status.success());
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
