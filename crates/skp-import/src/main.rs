use pero_skp_import::{INPUT_LIMIT, Result, convert};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::Path,
    process::ExitCode,
};

fn read_input(path: &Path) -> Result<Vec<u8>> {
    let file = File::open(path).map_err(|_| "Не удалось открыть исходный SKP.")?;
    let metadata = file
        .metadata()
        .map_err(|_| "Не удалось проверить исходный SKP.")?;
    if !metadata.is_file() {
        return Err("Ожидается исходный файл SKP.");
    }
    if metadata.len() > INPUT_LIMIT as u64 {
        return Err("Размер исходного файла превышает 250 МиБ.");
    }
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(metadata.len() as usize)
        .map_err(|_| "Недостаточно памяти для чтения исходного SKP.")?;
    file.take(INPUT_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Не удалось прочитать исходный SKP.")?;
    Ok(bytes)
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "Не удалось создать файл результата SKP.")?;
    if file.write_all(bytes).and_then(|_| file.sync_all()).is_err() {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err("Не удалось записать результат SKP.");
    }
    Ok(())
}

fn run() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [mode, input, target] = args.as_slice()
        && mode == "--inventory"
    {
        let report = pero_skp_import::inventory(&read_input(Path::new(input))?)?;
        let json = serde_json::to_vec(&report).map_err(|_| "Ошибка сериализации описи SKP.")?;
        return write_new(Path::new(target), &json);
    }
    let [input, glb, scene, title] = args.as_slice() else {
        return Err("Используйте pero-skp-import INPUT.skp OUTPUT.glb OUTPUT.json TITLE.");
    };
    let input = read_input(Path::new(input))?;
    let output = convert(&input, &title.to_string_lossy())?;
    let glb_path = Path::new(glb);
    write_new(glb_path, &output.glb)?;
    if let Err(message) = write_new(Path::new(scene), &output.scene_json) {
        let _ = std::fs::remove_file(glb_path);
        return Err(message);
    }
    Ok(())
}

fn main() -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    match std::panic::catch_unwind(run) {
        Ok(Ok(())) => ExitCode::SUCCESS,
        Ok(Err(message)) => {
            eprintln!("SKP: {message}");
            ExitCode::FAILURE
        }
        Err(_) => {
            eprintln!("SKP: Не удалось обработать структуру документа.");
            ExitCode::FAILURE
        }
    }
}
