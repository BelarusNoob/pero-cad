use std::{env, fs, path::PathBuf};

pub fn fixture(version: &str, name: &str) -> Vec<u8> {
    let cargo_home = env::var_os("CARGO_HOME").map(PathBuf::from).or_else(|| {
        env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(|home| PathBuf::from(home).join(".cargo"))
    });
    let checkout = cargo_home.expect("Cargo home").join("git/checkouts");
    let file = fs::read_dir(checkout)
        .expect("pinned SketchUp corpus in Cargo checkout")
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("skpwright-")
        })
        .map(|entry| entry.path().join("e6adc79/corpus").join(version).join(name))
        .find(|path| path.is_file())
        .expect("pinned SKPwright e6adc79 fixture");
    fs::read(file).expect("read SKP corpus fixture")
}
