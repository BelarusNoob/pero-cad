use pero_skp_import::convert;
use serde_json::Value;
use std::{env, fs, path::PathBuf};

fn fixture(version: &str, name: &str) -> Vec<u8> {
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

fn scene(version: &str, name: &str) -> Value {
    let bytes = fixture(version, name);
    let converted = convert(&bytes, "Контрольные размеры").expect("convert existing fixture");
    serde_json::from_slice(&converted.scene_json).expect("view metadata")
}

fn point(value: &Value) -> [f64; 3] {
    std::array::from_fn(|axis| value[axis].as_f64().expect("point coordinate"))
}

fn close(actual: f64, expected: f64) {
    assert!((actual - expected).abs() < 0.02, "{actual} != {expected}");
}

#[test]
fn imports_actual_linear_dimensions_in_world_millimetres() {
    for version in ["2017", "2026"] {
        let view = scene(version, "dimension.skp");
        let dimensions = view["authoredDimensions"]
            .as_array()
            .expect("two authored dimensions");
        assert_eq!(dimensions.len(), 2);
        for dimension in dimensions {
            assert_eq!(dimension["kind"], "linear");
            assert_eq!(dimension["source"], "skp");
            close(dimension["valueMm"].as_f64().unwrap(), 1_000.0);
            assert_ne!(point(&dimension["start"]), point(&dimension["end"]));
        }
        // Габариты авторских размеров в открытом SketchUp зафиксированы корпусом.
        // Размер вдоль Y исходника смещён вверх по Z. Второй идёт вдоль Z
        // и смещён по X. Здесь координаты после смены осей на Y-up.
        let first = dimensions
            .iter()
            .find(|dimension| point(&dimension["start"])[0].abs() < 0.02)
            .unwrap();
        let second = dimensions
            .iter()
            .find(|dimension| point(&dimension["start"])[0] > 999.0)
            .unwrap();
        close(point(&first["lineStart"])[1], 45.575849244608676 * 25.4);
        close(point(&first["lineEnd"])[1], 45.575849244608676 * 25.4);
        close(point(&second["lineStart"])[0], 47.800271063539704 * 25.4);
        close(point(&second["lineEnd"])[0], 47.800271063539704 * 25.4);
        close(point(&second["start"])[2], -1_000.0);
    }
}

#[test]
fn imports_actual_circle_diameter_and_author_leader() {
    for version in ["2017", "2026"] {
        let view = scene(version, "dimension-radial.skp");
        let dimensions = view["authoredDimensions"]
            .as_array()
            .expect("authored circle diameter");
        assert_eq!(dimensions.len(), 1);
        let diameter = &dimensions[0];
        assert_eq!(diameter["kind"], "diameter");
        assert_eq!(diameter["source"], "skp");
        close(diameter["valueMm"].as_f64().unwrap(), 1_000.0);
        let authored_end = point(&diameter["lineEnd"]);
        close(authored_end[0], -94.87648086021346 * 25.4);
        close(authored_end[1], 0.0);
        close(authored_end[2], -16.0893327115242 * 25.4);
        assert_eq!(diameter["labelPosition"], diameter["lineEnd"]);
    }
}

#[test]
fn resolves_the_author_edge_midpoint_and_second_component_instance() {
    let midpoint = scene("pairs/anchors", "dim-midpoint.skp");
    let dimensions = midpoint["authoredDimensions"].as_array().unwrap();
    assert_eq!(dimensions.len(), 1);
    let dimension = &dimensions[0];
    assert_eq!(point(&dimension["start"]), [500.0, 1000.0, 0.0]);
    assert_eq!(point(&dimension["end"]), [1000.0, 1000.0, -1000.0]);
    close(dimension["valueMm"].as_f64().unwrap(), 1250000.0_f64.sqrt());

    let second_instance = scene("pairs/anchors", "dim-second-instance.skp");
    let dimensions = second_instance["authoredDimensions"].as_array().unwrap();
    assert_eq!(dimensions.len(), 1);
    let dimension = &dimensions[0];
    for (actual, expected) in point(&dimension["start"])
        .into_iter()
        .zip([1243.0125, 795.3375, 0.0])
    {
        close(actual, expected);
    }
    for (actual, expected) in point(&dimension["end"])
        .into_iter()
        .zip([2227.2625, 795.3375, 0.0])
    {
        close(actual, expected);
    }
    close(dimension["valueMm"].as_f64().unwrap(), 984.25);
}

#[test]
fn omits_authored_sizes_when_the_original_has_none() {
    for version in ["2017", "2026"] {
        assert!(
            scene(version, "box.skp")
                .get("authoredDimensions")
                .is_none()
        );
    }
}
