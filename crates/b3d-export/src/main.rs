mod native;
mod scene;

#[cfg(test)]
mod tests;

#[rustfmt::skip]
#[path = "upstream/b3d.rs"]
#[allow(dead_code)]
mod b3d;
#[rustfmt::skip]
#[path = "upstream/contour.rs"]
#[allow(dead_code)]
mod contour;

use std::io::{self, Read, Write};
use std::path::Path;
use std::process::ExitCode;

const MAX_SCENE_BYTES: u64 = 16 * 1024 * 1024;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("pero-b3d-export: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let output = args
        .next()
        .ok_or("usage: pero-b3d-export OUTPUT.b3d < scene.json")?;
    if args.next().is_some() {
        return Err("usage: pero-b3d-export OUTPUT.b3d < scene.json".into());
    }

    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_SCENE_BYTES + 1)
        .read_to_end(&mut input)?;
    if input.len() as u64 > MAX_SCENE_BYTES {
        return Err("scene exceeds 16 MiB".into());
    }

    let scene = serde_json::from_slice(&input)?;
    let model = native::build(&scene)?;
    write_file(Path::new(&output), &verified_bytes(&model)?)?;
    Ok(())
}

fn verified_bytes(model: &b3d::File) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let bytes = b3d::write(model);
    if &b3d::parse(&bytes)? != model {
        return Err("B3D readback differs from the native model".into());
    }
    Ok(bytes)
}

fn write_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(path)?;
    Ok(())
}
