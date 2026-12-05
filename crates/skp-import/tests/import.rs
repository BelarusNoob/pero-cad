mod support;

use glam::{Vec2, Vec3};
use pero_skp_import::{INPUT_LIMIT, convert};
use serde_json::{Value, json};
use skpwright::{
    ArchiveTarget, Container, Definition, DefinitionKind, Diagnostic, Document, GeometryRun, Layer,
    Material, Mesh, MeshEdge, MeshFace, Model, Owner, PbrMaterial, PlacedInstance, Record, Release,
    Revision, StreamDocument, Value as SkpValue, detect_container,
};
use support::fixture;

fn box_mesh(x: f64, y: f64, z: f64) -> Mesh {
    let vertices = vec![
        [0., 0., 0.],
        [x, 0., 0.],
        [x, y, 0.],
        [0., y, 0.],
        [0., 0., z],
        [x, 0., z],
        [x, y, z],
        [0., y, z],
    ];
    let faces = [
        ([0, 3, 2, 1], [0., 0., -1.]),
        ([4, 5, 6, 7], [0., 0., 1.]),
        ([0, 1, 5, 4], [0., -1., 0.]),
        ([1, 2, 6, 5], [1., 0., 0.]),
        ([2, 3, 7, 6], [0., 1., 0.]),
        ([3, 0, 4, 7], [-1., 0., 0.]),
    ]
    .into_iter()
    .map(|(ring, normal)| MeshFace {
        outer: ring.to_vec(),
        normal,
        front_material: Some(1),
        back_material: Some(1),
        ..Default::default()
    })
    .collect();
    let edges = [
        (0, 1),
        (1, 2),
        (2, 3),
        (3, 0),
        (4, 5),
        (5, 6),
        (6, 7),
        (7, 4),
        (0, 4),
        (1, 5),
        (2, 6),
        (3, 7),
    ]
    .into_iter()
    .map(|(v0, v1)| MeshEdge {
        v0,
        v1,
        ..Default::default()
    })
    .collect();
    Mesh {
        vertices,
        faces,
        edges,
        ..Default::default()
    }
}

fn placed(x: f64, sign: f64, layer: u16) -> PlacedInstance {
    PlacedInstance {
        defref: 1,
        layer,
        transform: [
            sign,
            0.,
            0.,
            0.,
            1.,
            0.,
            0.,
            0.,
            1.,
            x * skpwright::INCH,
            0.,
            0.,
            1.,
        ],
        ..Default::default()
    }
}

fn model() -> Model {
    Model {
        definitions: vec![Definition {
            name: "Фасад".into(),
            kind: DefinitionKind::Component,
            map_index: Some(1),
            ..Default::default()
        }],
        definition_links: vec![(1, 0)],
        materials: vec![Material::Solid {
            name: "Дуб".into(),
            rgba: [190, 130, 75, 255],
            colorize_type: 0,
            opacity: 1.,
        }],
        material_links: vec![(1, 0)],
        layers: vec![
            Layer {
                name: "Layer0".into(),
                visible: true,
                rgba: [255; 4],
            },
            Layer {
                name: "Скрытый".into(),
                visible: false,
                rgba: [255; 4],
            },
        ],
        layer_links: vec![(0, 0), (1, 1)],
        geometry: vec![
            GeometryRun {
                def_index: Some(1),
                mesh: box_mesh(0.5, 0.04, 0.4),
                ..Default::default()
            },
            GeometryRun {
                placed: vec![placed(0., 1., 0), placed(0.75, -1., 0), placed(3., 1., 1)],
                ..Default::default()
            },
        ],
        ..Default::default()
    }
}

fn glb_document(raw: &[u8]) -> (Value, &[u8]) {
    assert_eq!(&raw[..4], b"glTF");
    let json_len = u32::from_le_bytes(raw[12..16].try_into().unwrap()) as usize;
    assert_eq!(&raw[16..20], b"JSON");
    let end = 20 + json_len;
    assert_eq!(&raw[end + 4..end + 8], b"BIN\0");
    (
        serde_json::from_slice(&raw[20..end]).unwrap(),
        &raw[end + 8..],
    )
}

fn pbr_control() -> (Model, usize, PbrMaterial) {
    let model = Model::parse(&fixture("2026", "material-one-face.skp")).unwrap();
    let face = model
        .geometry
        .iter()
        .filter(|run| run.def_index.is_none())
        .flat_map(|run| &run.mesh.faces)
        .find(|face| face.pid == 4848)
        .unwrap();
    assert!(face.texture.is_none());
    let slot = face.front_material.unwrap();
    assert_eq!(model.applied_size_of(slot), Some((120., 48.)));
    let material_index = model
        .material_links
        .iter()
        .find(|(key, _)| *key == slot)
        .unwrap()
        .1;

    let donor = Model::parse(&fixture("2027", "g-pbr-full.skp")).unwrap();
    let [(_, paint)] = donor.features.material_pbr.as_slice() else {
        panic!("В PBR-доноре один физический материал")
    };
    assert!(
        paint.workflow == 1
            && paint.enable_roughness
            && paint.enable_metalness
            && paint.enable_normal
            && paint.enable_occlusion
    );
    (model, material_index, paint.clone())
}

fn write_pbr_control(model: &Model) -> Vec<u8> {
    // Контроль записывает Skpwright. Грань и байты карт происходят из двух нативных образцов.
    Document::from_model_for(model, ArchiveTarget::Revision(Revision::R18))
        .unwrap()
        .write()
        .unwrap()
}

fn write_mapped_control(model: &mut Model, index: usize, paint: PbrMaterial) -> Vec<u8> {
    model.features.material_pbr.retain(|(key, _)| *key != index);
    model.features.material_pbr.push((index, paint));
    write_pbr_control(model)
}

fn glb_image<'a>(gltf: &Value, bin: &'a [u8], texture: &Value) -> &'a [u8] {
    let source = &gltf["textures"][texture["index"].as_u64().unwrap() as usize]["source"];
    let image = &gltf["images"][source.as_u64().unwrap() as usize];
    let view = &gltf["bufferViews"][image["bufferView"].as_u64().unwrap() as usize];
    let offset = view["byteOffset"].as_u64().unwrap_or(0) as usize;
    &bin[offset..offset + view["byteLength"].as_u64().unwrap() as usize]
}

fn png_pixels(bytes: &[u8]) -> ([u32; 2], Vec<u8>) {
    let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    let header = reader.next_frame(&mut pixels).unwrap();
    assert_eq!(header.color_type, png::ColorType::Rgb);
    ([header.width, header.height], pixels)
}

fn glb_vertices<const N: usize>(gltf: &Value, bin: &[u8], attribute: &str) -> Vec<[f32; N]> {
    gltf["meshes"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|mesh| mesh["primitives"].as_array().unwrap())
        .flat_map(|primitive| {
            let accessor = &primitive["attributes"][attribute];
            let info = &gltf["accessors"][accessor.as_u64().unwrap() as usize];
            (0..info["count"].as_u64().unwrap() as usize)
                .map(move |index| float_attribute(gltf, bin, accessor, index))
        })
        .collect()
}

#[test]
fn imports_pbr_maps_applied_to_an_affine_native_face() {
    let (mut model, index, paint) = pbr_control();
    let baseline = convert(&write_pbr_control(&model), "Контроль PBR SketchUp").unwrap();
    let source = write_mapped_control(&mut model, index, paint.clone());
    let parsed = Model::parse(&source).unwrap();
    assert_eq!(parsed.version, "{27.0.267}");
    assert!(
        parsed
            .features
            .material_pbr
            .contains(&(index, paint.clone()))
    );

    let converted = convert(&source, "Контроль PBR SketchUp")
        .expect("Выбранная аффинная грань отображается с четырьмя картами PBR");
    assert!(
        converted.scene_json == baseline.scene_json,
        "Метаданные изделия изменились"
    );
    let (gltf, bin) = glb_document(&converted.glb);
    let (plain, plain_bin) = glb_document(&baseline.glb);
    for attribute in ["POSITION", "NORMAL"] {
        assert_eq!(
            glb_vertices::<3>(&gltf, bin, attribute),
            glb_vertices::<3>(&plain, plain_bin, attribute)
        );
    }
    assert_eq!(
        glb_vertices::<2>(&gltf, bin, "TEXCOORD_0"),
        glb_vertices::<2>(&plain, plain_bin, "TEXCOORD_0")
    );
    let material = gltf["materials"]
        .as_array()
        .unwrap()
        .iter()
        .find(|material| material["normalTexture"].is_object())
        .unwrap();
    let pbr = &material["pbrMetallicRoughness"];
    for (field, expected) in [("metallicFactor", 0.7), ("roughnessFactor", 0.3)] {
        assert!(
            (pbr[field].as_f64().unwrap() - expected).abs() < 1e-6,
            "{field}"
        );
    }
    assert!(pbr["baseColorTexture"].is_object());
    assert_eq!(
        png_pixels(glb_image(&gltf, bin, &pbr["metallicRoughnessTexture"])),
        ([4, 4], [255, 97, 97].repeat(16))
    );
    assert!((material["normalTexture"]["scale"].as_f64().unwrap() - 0.6).abs() < 1e-6);
    assert_eq!(
        png_pixels(glb_image(&gltf, bin, &material["normalTexture"])),
        ([4, 4], [200, 195, 20].repeat(16))
    );
    assert!((material["occlusionTexture"]["strength"].as_f64().unwrap() - 0.4).abs() < 1e-6);
    assert_eq!(
        glb_image(&gltf, bin, &material["occlusionTexture"]),
        paint.occlusion.unwrap().png
    );
}

#[test]
fn preserves_pbr_only_materials_with_the_explicit_repeat() {
    let (mut model, index, mut paint) = pbr_control();
    let baseline = convert(&write_pbr_control(&model), "Раппорт PBR SketchUp").unwrap();
    let Material::Textured {
        name,
        avg_rgba,
        opacity,
        colorize_type,
        ..
    } = model.materials[index].clone()
    else {
        panic!("В контроле есть основная текстура")
    };
    model.materials[index] = Material::Solid {
        name,
        rgba: avg_rgba.unwrap(),
        opacity,
        colorize_type,
    };
    let without_repeat = write_mapped_control(&mut model, index, paint.clone());
    assert_eq!(
        convert(&without_repeat, "Раппорт PBR SketchUp").err(),
        Some("В SKP не указан раппорт физического материала без основной текстуры.")
    );

    paint.scale = Some([120., 48.]);
    let source = write_mapped_control(&mut model, index, paint);
    let converted = convert(&source, "Раппорт PBR SketchUp").unwrap();
    let (gltf, bin) = glb_document(&converted.glb);
    let (plain, plain_bin) = glb_document(&baseline.glb);
    assert_eq!(
        glb_vertices::<2>(&gltf, bin, "TEXCOORD_0"),
        glb_vertices::<2>(&plain, plain_bin, "TEXCOORD_0")
    );
    let material = gltf["materials"]
        .as_array()
        .unwrap()
        .iter()
        .find(|material| material["normalTexture"].is_object())
        .unwrap();
    let pbr = &material["pbrMetallicRoughness"];
    assert!(pbr.get("baseColorTexture").is_none());
    assert!(pbr["metallicRoughnessTexture"].is_object());
}

fn gray_png(width: u32, height: u32, pixels: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Grayscale);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(pixels).unwrap();
    writer.finish().unwrap();
    bytes
}

#[test]
fn packs_metallic_roughness_with_shared_repeat_and_neutral_missing_channels() {
    let (mut model, index, mut paint) = pbr_control();
    paint.enable_normal = false;
    paint.enable_occlusion = false;
    paint.roughness.as_mut().unwrap().png = gray_png(2, 1, &[0, 100]);
    paint.metallic.as_mut().unwrap().png = gray_png(3, 1, &[25, 50, 75]);
    let variants = [
        (true, true, true, [238, 205, 172], [25, 50, 75]),
        (false, true, false, [0, 100, 0], [255; 3]),
        (true, false, true, [255; 3], [25, 50, 75]),
    ];
    for (metallic, roughness, invert, green, blue) in variants {
        let mut paint = paint.clone();
        paint.enable_metalness = metallic;
        paint.enable_roughness = roughness;
        paint.roughness_texture_invert = invert;
        let source = write_mapped_control(&mut model, index, paint);
        let converted = convert(&source, "Каналы PBR SketchUp").unwrap();
        let (gltf, bin) = glb_document(&converted.glb);
        let info = gltf["materials"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|material| material["pbrMetallicRoughness"].get("metallicRoughnessTexture"))
            .unwrap();
        let (dims, pixels) = png_pixels(glb_image(&gltf, bin, info));
        let width = if metallic { 3 } else { 2 };
        assert_eq!(dims, [width, 1]);
        let expected = (0..width as usize)
            .flat_map(|x| [255, green[x], blue[x]])
            .collect::<Vec<_>>();
        assert_eq!(pixels, expected);
    }
}

#[test]
fn rejects_mismatched_repeats_and_projective_pbr_mapping() {
    let (mut model, index, mut paint) = pbr_control();
    paint.scale = Some([240., 48.]);
    let source = write_mapped_control(&mut model, index, paint.clone());
    assert_eq!(
        convert(&source, "Контроль проекции PBR SketchUp").err(),
        Some("Раппорт карт PBR SKP отличается от раппорта основной текстуры.")
    );

    let mut model = Model::parse(&fixture("2026", "pin-one.skp")).unwrap();
    let face = model
        .geometry
        .iter()
        .filter(|run| run.def_index.is_none())
        .flat_map(|run| &run.mesh.faces)
        .find(|face| face.pid == 4748)
        .unwrap();
    let slot = face.back_material.unwrap();
    let index = model
        .material_links
        .iter()
        .find(|(key, _)| *key == slot)
        .unwrap()
        .1;
    paint.scale = None;
    let source = write_mapped_control(&mut model, index, paint);
    assert_eq!(
        convert(&source, "Контроль проекции PBR SketchUp").err(),
        Some("Проективное размещение карт PBR SKP пока не поддерживается.")
    );
}

#[test]
fn leaves_opengl_normal_bytes_unchanged() {
    let (mut model, index, mut paint) = pbr_control();
    paint.normal_map_style = 0;
    let expected = paint.normal.as_ref().unwrap().png.clone();
    let source = write_mapped_control(&mut model, index, paint);
    let converted = convert(&source, "Нормаль PBR SketchUp").unwrap();
    let (gltf, bin) = glb_document(&converted.glb);
    let normal = gltf["materials"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|material| material.get("normalTexture"))
        .unwrap();
    assert_eq!(glb_image(&gltf, bin, normal), expected);
}

#[test]
fn rejects_excessive_or_damaged_pbr_pngs_inside_valid_skp() {
    let (mut model, index, paint) = pbr_control();
    let oversized = gray_png(4097, 1, &[0; 4097]);
    let mut damaged = paint.occlusion.as_ref().unwrap().png.clone();
    *damaged.last_mut().unwrap() ^= 1;
    for (png, error) in [
        (oversized, "Размер карты PBR SKP превышает 4096 пикселей."),
        (
            damaged,
            "Карта PBR SKP повреждена или имеет неподдерживаемый формат PNG.",
        ),
    ] {
        let mut paint = paint.clone();
        paint.occlusion.as_mut().unwrap().png = png;
        let source = write_mapped_control(&mut model, index, paint);
        assert_eq!(
            convert(&source, "Проверка карт PBR SketchUp").err(),
            Some(error)
        );
    }
}

fn pbr_xml_controls(variants: &[(&str, &str)], enabled: bool) -> Vec<Vec<u8>> {
    let (mut model, index, mut paint) = pbr_control();
    paint.enable_metalness = enabled;
    paint.enable_roughness = enabled;
    paint.enable_normal = enabled;
    paint.enable_occlusion = enabled;
    let control = write_mapped_control(&mut model, index, paint);
    let document = Document::open(&control).unwrap();
    let entry = "materials/[Wood Floor Light]/material.xml";
    let xml = std::str::from_utf8(document.entry(entry).unwrap()).unwrap();
    variants
        .iter()
        .map(|(before, after)| {
            assert!(
                xml.contains(before),
                "В контрольном XML отсутствует {before}"
            );
            let mut document = document.clone();
            document.set_entry(entry, xml.replacen(before, after, 1).into_bytes());
            document.write().unwrap()
        })
        .collect()
}

fn assert_ambiguous_pbr_rejected(variants: &[(&str, &str)]) {
    let results: Vec<_> = pbr_xml_controls(variants, true)
        .iter()
        .map(|control| convert(control, "Контроль параметров PBR SketchUp").err())
        .collect();
    assert_eq!(
        results,
        vec![
            Some("Неподдерживаемые параметры физического материала SKP.");
            variants.len()
        ]
    );
}

#[test]
fn rejects_ambiguous_pbr_repeat_in_material_xml() {
    assert_ambiguous_pbr_rejected(&[
        (
            "<mat:pbrMR xScale=\"120\" yScale=\"48\">",
            "<mat:pbrMR xScale=\"неизвестно\" yScale=\"48\">",
        ),
        (
            "<mat:pbrMR xScale=\"120\" yScale=\"48\">",
            "<mat:pbrMR xScale=\"120\" yScale=\"48\" yScale=\"96\">",
        ),
    ]);
    let without_override = pbr_xml_controls(
        &[("<mat:pbrMR xScale=\"120\" yScale=\"48\">", "<mat:pbrMR>")],
        true,
    );
    assert!(convert(&without_override[0], "Контроль параметров PBR SketchUp").is_ok());
}

#[test]
fn rejects_ambiguous_pbr_properties_in_material_xml() {
    assert_ambiguous_pbr_rejected(&[
        (
            "<mat:enable_normal>1</mat:enable_normal>",
            "<mat:enable_normal>1</mat:enable_normal><mat:enable_normal>0</mat:enable_normal>",
        ),
        (
            "</mat:pbrMR>",
            "<mat:normal_texture id=\"3\" path=\"./tex_2.png\" file_name=\"tex.png\"/></mat:pbrMR>",
        ),
    ]);
}

#[test]
fn skp_pbr_xml_reads_the_entire_opening_tag() {
    let original = "<mat:pbrMR xScale=\"120\" yScale=\"48\">";
    let title = "Кавычки в раппорте SketchUp";
    let controls = pbr_xml_controls(
        &[
            (original, "<mat:pbrMR xScale='240' yScale='48'>"),
            (original, "<mat:pbrMR xScale=240 yScale=48>"),
            (original, "<mat:pbrMR xScale=\"120\" yScale=\"48\" tail>"),
        ],
        true,
    );
    let results: Vec<_> = controls
        .iter()
        .map(|bytes| convert(bytes, title).err())
        .collect();
    assert_eq!(
        results,
        [
            Some("Раппорт карт PBR SKP отличается от раппорта основной текстуры."),
            Some("Неподдерживаемые параметры физического материала SKP."),
            Some("Неподдерживаемые параметры физического материала SKP."),
        ]
    );

    let controls = pbr_xml_controls(
        &[
            (original, original),
            (original, "<mat:pbrMR xScale = '120' yScale\t= '48'>"),
            (original, "<mat:pbrMR xScale = '120' yScale = \"48\">"),
        ],
        true,
    );
    let expected = convert(&controls[0], title).unwrap();
    for bytes in &controls[1..] {
        let actual = convert(bytes, title).unwrap();
        assert!(actual.glb == expected.glb, "Допустимые кавычки меняют GLB");
        assert!(
            actual.scene_json == expected.scene_json,
            "Допустимые кавычки меняют сцену"
        );
    }
}

#[test]
fn skp_pbr_xml_marks_invalid_known_properties_before_using_defaults() {
    let controls = pbr_xml_controls(
        &[
            (
                "<mat:enable_normal>1</mat:enable_normal>",
                "<mat:enable_normal>?</mat:enable_normal>",
            ),
            (
                "<mat:normalScale>0.60000002</mat:normalScale>",
                "<mat:normalScale>?</mat:normalScale>",
            ),
            (
                "<mat:normalMapStyle>1</mat:normalMapStyle>",
                "<mat:normalMapStyle>?</mat:normalMapStyle>",
            ),
        ],
        true,
    );
    let results: Vec<_> = controls
        .iter()
        .map(|bytes| {
            let parsed = Model::parse(bytes).unwrap();
            let (_, paint) = parsed
                .features
                .material_pbr
                .iter()
                .find(|(_, paint)| paint.enable_roughness)
                .unwrap();
            paint.malformed
        })
        .collect();
    assert_eq!(results, [true; 3]);
}

#[test]
fn ignores_ambiguous_repeat_of_maps_disabled_in_sketchup() {
    let original = "<mat:pbrMR xScale=\"120\" yScale=\"48\">";
    let [base, damaged] = pbr_xml_controls(
        &[
            (original, original),
            (
                original,
                "<mat:pbrMR xScale=\"120\" yScale=\"48\" yScale=\"96\">",
            ),
        ],
        false,
    )
    .try_into()
    .unwrap();
    let base = convert(&base, "Неактивные карты PBR SketchUp").unwrap();
    let damaged = convert(&damaged, "Неактивные карты PBR SketchUp").unwrap();
    assert!(
        damaged.glb == base.glb,
        "GLB изменился из-за неактивных карт"
    );
    assert!(
        damaged.scene_json == base.scene_json,
        "Сцена изменилась из-за неактивных карт"
    );
}

fn vertex(document: &Value, bin: &[u8], accessor: &Value, index: usize) -> [f32; 3] {
    float_attribute(document, bin, accessor, index)
}

#[test]
fn imports_native_attributes_2017_with_thin_triangles() {
    check_native_bounds(
        "2017",
        "attributes.skp",
        [0., -601.6625, -31.75],
        [609.6, 0., 15.9162496],
    );
}

#[test]
fn imports_native_house_2017_with_thin_triangles() {
    check_native_house_bounds("2017");
}

#[test]
fn imports_native_house_2026_with_thin_triangles() {
    check_native_house_bounds("2026");
}

fn check_native_house_bounds(version: &str) {
    check_native_bounds(
        version,
        "house.skp",
        [-0.0009144, 0., -9182.1],
        [9144.00122682, 2540., 0.00022606],
    );
}

fn check_native_bounds(version: &str, name: &str, min_mm: [f64; 3], max_mm: [f64; 3]) {
    let converted = convert(&fixture(version, name), "Грани SketchUp")
        .unwrap_or_else(|error| panic!("{version}/{name}: {error}"));
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    let (doc, _) = glb_document(&converted.glb);
    assert!(!doc["meshes"].as_array().unwrap().is_empty());
    // Контрольные габариты получены после преобразования координат экспорта SketchUp DAE.
    for (bound, coordinates) in [("min", min_mm), ("max", max_mm)] {
        for (axis, expected) in coordinates.into_iter().enumerate() {
            let actual = scene["bounds"][bound][axis].as_f64().unwrap();
            assert!(
                (actual - expected).abs() < 0.02,
                "{version}/{name} {axis}: {actual} != {expected}"
            );
        }
    }
}

const LEGACY_STREAMS: [&str; 10] = ["3", "4", "5", "6", "7", "8", "2013", "2014", "2015", "2016"];

fn legacy_preview(version: &str, name: &str) -> pero_skp_import::Converted {
    let bytes = fixture(version, name);
    assert_eq!(
        detect_container(&bytes),
        Container::Stream,
        "{version}/{name}"
    );
    convert(&bytes, "Нативная модель SketchUp")
        .unwrap_or_else(|error| panic!("{version}/{name}: {error}"))
}

fn legacy_mesh_triangles(doc: &Value, bin: &[u8], mesh: &Value) -> Vec<[Vec3; 3]> {
    let mut triangles = Vec::new();
    for primitive in mesh["primitives"].as_array().unwrap() {
        assert_eq!(primitive["mode"], 4);
        assert!(primitive.get("indices").is_none());
        let position = &primitive["attributes"]["POSITION"];
        let count = doc["accessors"][position.as_u64().unwrap() as usize]["count"]
            .as_u64()
            .unwrap() as usize;
        assert_eq!(count % 3, 0);
        for offset in (0..count).step_by(3) {
            triangles.push(std::array::from_fn(|i| {
                Vec3::from(vertex(doc, bin, position, offset + i))
            }));
        }
    }
    triangles
}

fn check_legacy_boxes(version: &str, name: &str, expected: &[([f32; 3], [f32; 3])]) {
    let converted = legacy_preview(version, name);
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    let (doc, bin) = glb_document(&converted.glb);
    assert_eq!(
        scene["previewParts"].as_array().unwrap().len(),
        expected.len(),
        "{version}/{name}"
    );
    let meshes = doc["meshes"].as_array().unwrap();
    assert_eq!(meshes.len(), expected.len(), "{version}/{name}");
    let mut regions = Vec::new();
    for mesh in meshes {
        let triangles = legacy_mesh_triangles(&doc, bin, mesh);
        assert_eq!(triangles.len(), 12, "{version}/{name}");
        let min = triangles
            .iter()
            .flatten()
            .copied()
            .reduce(Vec3::min)
            .unwrap();
        let max = triangles
            .iter()
            .flatten()
            .copied()
            .reduce(Vec3::max)
            .unwrap();
        let center = (min + max) / 2.;
        for [a, b, c] in triangles {
            assert!(
                (b - a).cross(c - a).dot(a - center) > 0.,
                "{version}/{name}: грань обращена внутрь"
            );
        }
        regions.push((min, max));
    }
    regions.sort_by(|a, b| a.0.x.total_cmp(&b.0.x));
    for ((min, max), &(expected_min, expected_max)) in regions.into_iter().zip(expected) {
        assert!(
            min.distance(Vec3::from(expected_min)) < 2e-6,
            "{version}/{name}: {min}"
        );
        assert!(
            max.distance(Vec3::from(expected_max)) < 2e-6,
            "{version}/{name}: {max}"
        );
    }
}

#[test]
fn opens_legacy_native_metadata_fixtures() {
    // Остальные сохранения SketchUp Make 2017 проверяются по геометрии ниже.
    for version in LEGACY_STREAMS {
        for name in [
            "annotation-order.skp",
            "geo-located.skp",
            "long-name.skp",
            "match-photo.skp",
            "render-aa-off.skp",
        ] {
            legacy_preview(version, name);
        }
    }
}

#[test]
fn opens_sketchup_26_2_zero_meta_revision_without_changing_cube() {
    let bytes = fixture("2027", "rev-r74-0-box.skp");
    assert_eq!(detect_container(&bytes), Container::Zip);
    let model = Model::parse(&bytes).unwrap();
    assert_eq!(model.version, "{26.2.0}");
    assert_eq!(model.revision.map(|revision| revision.0), Some(0));
    assert!(matches!(
        model.diagnostics.as_slice(),
        [Diagnostic::RevisionMismatch {
            meta: 0,
            header: 17
        }]
    ));

    let title = "Контроль ревизии ZIP";
    let expected = convert(&fixture("2026", "box.skp"), title).unwrap();
    let converted =
        convert(&bytes, title).expect("ZIP с подтверждёнными ревизиями 0 и 17 открывается");
    assert!(
        converted.glb == expected.glb,
        "GLB контрольного куба изменился"
    );
    assert!(
        converted.scene_json == expected.scene_json,
        "Сцена контрольного куба изменилась"
    );
}

fn with_zip_version(mut bytes: Vec<u8>, version: &str) -> Vec<u8> {
    let current: Vec<u8> = "{26.2.0}"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let replacement: Vec<u8> = version.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let at = bytes[..64]
        .windows(current.len())
        .position(|window| window == current)
        .expect("Строка версии в заголовке нативного SKP");
    bytes[at..at + current.len()].copy_from_slice(&replacement);
    bytes
}

#[test]
fn legacy_support_respects_the_stream_version_and_container() {
    // У архива меняется только версия в наружном заголовке, сам контейнер остаётся ZIP.
    let mislabeled = with_zip_version(fixture("2026", "box.skp"), "{16.2.0}");
    assert_eq!(detect_container(&mislabeled), Container::Zip);
    assert_eq!(
        convert(&mislabeled, "Куб SketchUp").err(),
        Some("Эта версия документа SKP пока не поддерживается.")
    );
}

#[test]
fn rejects_zero_meta_revision_with_unconfirmed_outer_version() {
    let bytes = fixture("2027", "rev-r74-0-box.skp");
    let record = b"VFF\x08\x00\x01\x00\x11\x00";
    let header_revision = bytes[..64]
        .windows(record.len())
        .position(|window| window == record)
        .expect("Структура наружной ревизии ZIP SKP")
        + 7;
    for outside in [0, 18, 19] {
        let mut bytes = bytes.clone();
        bytes[header_revision] = outside;
        assert_eq!(
            convert(&bytes, "Контроль ревизии ZIP").err(),
            Some("Эта версия документа SKP пока не поддерживается."),
            "наружная ревизия {outside}"
        );
    }
    let mut unrecognized_header = bytes.clone();
    unrecognized_header[header_revision - 7] = b'U';
    assert_eq!(
        convert(&unrecognized_header, "Контроль ревизии ZIP").err(),
        Some("Эта версия документа SKP пока не поддерживается.")
    );
    let newer = with_zip_version(bytes, "{26.3.0}");
    assert_eq!(
        convert(&newer, "Контроль ревизии ZIP").err(),
        Some("Эта версия документа SKP пока не поддерживается.")
    );
}

#[test]
fn rejects_archive_with_revision_19_in_metadata() {
    let bytes = fixture("2027", "rev-r74-19-refused.skp");
    assert_eq!(
        convert(&bytes, "Контроль ревизии ZIP").err(),
        Some("Структуру или материалы документа SKP не удалось прочитать полностью.")
    );
}

#[test]
fn refuses_zero_meta_revision_if_metadata_is_malformed() {
    let bytes = fixture("2027", "rev-r74-0-box.skp");
    let mut document = Document::open(&bytes).unwrap();
    let mut meta = document.entry("meta/meta.dat").unwrap().to_vec();
    let length = u32::from_le_bytes(meta[2..6].try_into().unwrap());
    assert_eq!(length as usize + 6, meta.len());
    meta[2..6].copy_from_slice(&(length + 1).to_le_bytes());
    meta.push(0);
    document.set_entry("meta/meta.dat", meta);
    let bytes = document.write().unwrap();
    let model = Model::parse(&bytes).unwrap();
    assert!(model.diagnostics.iter().any(|entry| matches!(
        entry,
        Diagnostic::RevisionMismatch {
            meta: 0,
            header: 17
        }
    )));
    assert!(
        model
            .diagnostics
            .iter()
            .any(|entry| matches!(entry, Diagnostic::MalformedMeta { .. }))
    );
    assert_eq!(
        convert(&bytes, "Контроль ревизии ZIP").err(),
        Some("Эта версия документа SKP пока не поддерживается.")
    );
}

#[test]
fn rejects_zero_revision_if_metadata_identity_is_ambiguous() {
    let bytes = fixture("2027", "rev-r74-0-box.skp");
    let document = Document::open(&bytes).unwrap();
    let meta = document.entry("meta/meta.dat").unwrap();
    let newer = Document::open(&fixture("2027", "rev-r74-19-refused.skp")).unwrap();
    let newer_meta = newer.entry("meta/meta.dat").unwrap();
    let rename = |mut bytes: Vec<u8>| {
        let alias = b"meta/metb.dat";
        let offsets: Vec<_> = bytes
            .windows(alias.len())
            .enumerate()
            .filter_map(|(offset, name)| (name == alias).then_some(offset))
            .collect();
        assert_eq!(
            offsets.len(),
            2,
            "Имя записано в локальном заголовке и каталоге ZIP"
        );
        for offset in offsets {
            bytes[offset..offset + alias.len()].copy_from_slice(b"meta/meta.dat");
        }
        bytes
    };

    let mut repeated_field = meta.to_vec();
    let len = u32::from_le_bytes(repeated_field[2..6].try_into().unwrap());
    let next = Record::u16(0x74, 19).to_bytes();
    repeated_field[2..6].copy_from_slice(&(len + next.len() as u32).to_le_bytes());
    repeated_field.extend(next);
    let mut repeated_root = meta.to_vec();
    repeated_root.extend_from_slice(newer_meta);
    let mut unknown_root = meta.to_vec();
    unknown_root[..2].copy_from_slice(&0x65u16.to_le_bytes());
    let mut repeated_entry = document.clone();
    repeated_entry.set_entry("meta/metb.dat", newer_meta.to_vec());

    let mut cases = vec![("две записи ZIP", rename(repeated_entry.write().unwrap()))];
    for (name, meta) in [
        ("два поля ревизии", repeated_field),
        ("два корня", repeated_root),
        ("неизвестный корень", unknown_root),
    ] {
        let mut document = document.clone();
        document.set_entry("meta/meta.dat", meta);
        cases.push((name, document.write().unwrap()));
    }
    let observed: Vec<_> = cases
        .iter()
        .map(|(name, bytes)| {
            let model = Model::parse(bytes).unwrap();
            assert_eq!(model.revision.map(|revision| revision.0), Some(0), "{name}");
            assert!(
                model.diagnostics.iter().any(|entry| matches!(
                    entry,
                    Diagnostic::RevisionMismatch {
                        meta: 0,
                        header: 17
                    }
                )),
                "{name}"
            );
            (*name, convert(bytes, "Контроль ревизии ZIP").err())
        })
        .collect();
    assert!(
        observed
            .iter()
            .all(|(_, error)| *error == Some("Эта версия документа SKP пока не поддерживается.")),
        "{observed:?}"
    );
}

#[test]
fn opens_native_zip_list_dictionaries_without_changing_cube() {
    let title = "Куб SketchUp";
    let plain = convert(&fixture("2027", "n-base.skp"), title).unwrap();
    for (name, owner) in [
        ("n-attr-environments.skp", Owner::Environments),
        ("n-attr-hatchpatterns.skp", Owner::HatchPatterns),
    ] {
        let bytes = fixture("2027", name);
        let converted = convert(&bytes, title).unwrap_or_else(|error| panic!("{name}: {error}"));
        assert!(converted.glb == plain.glb, "{name}: GLB куба изменился");
        assert!(
            converted.scene_json == plain.scene_json,
            "{name}: сцена куба изменилась"
        );

        let model = Model::parse(&bytes).unwrap();
        let attrs = model
            .dictionaries
            .iter()
            .find(|attrs| attrs.owner == owner)
            .unwrap();
        let [dictionary] = attrs.dictionaries.as_slice() else {
            panic!("{name}: состав словарей изменился")
        };
        assert_eq!(dictionary.name, "d", "{name}");
        assert_eq!(
            dictionary.entries,
            [("k".to_owned(), SkpValue::Text("v".to_owned()))],
            "{name}"
        );
    }
}

#[test]
fn rejects_unknown_or_partial_zip_list_dictionaries() {
    let mut document = Document::open(&fixture("2027", "n-attr-environments.skp")).unwrap();
    let tree = document.tree().unwrap();
    let cases: [(&str, fn(&mut Record)); 10] = [
        ("блок после списка", |list| {
            list.children_mut().unwrap().swap(0, 1)
        }),
        ("повтор блока", |list| {
            let children = list.children_mut().unwrap();
            children.insert(1, children[0].clone());
        }),
        ("повтор списка", |list| {
            let children = list.children_mut().unwrap();
            children.push(children[1].clone());
        }),
        ("усечённое тело блока", |list| {
            list.set(Record::leaf(0x05dc, [0]));
        }),
        ("идентификатор у списка", |list| {
            list.get_mut(0x05dc).unwrap().set(Record::u32(0x05de, 7));
        }),
        ("неизвестный сосед", |list| {
            list.set(Record::empty(0xffff));
        }),
        ("неизвестное поле словаря", |list| {
            list.path_mut(&[0x05dc, 0x05dd, 0x36b1, 0x36b2, 0x36b3])
                .unwrap()
                .set(Record::empty(0x36ff));
        }),
        (
            "неизвестное типизированное значение",
            |list| {
                *list
                    .path_mut(&[0x05dc, 0x05dd, 0x36b1, 0x36b2, 0x36b3, 0x36b5, 0x38a4])
                    .unwrap() = Record::kids(0x38a4, vec![Record::empty(0x38ff)]);
            },
        ),
        ("повтор ключа", |list| {
            let pairs = list
                .path_mut(&[0x05dc, 0x05dd, 0x36b1, 0x36b2, 0x36b3, 0x36b5])
                .unwrap()
                .children_mut()
                .unwrap();
            pairs.extend_from_within(..);
        }),
        ("повтор имени словаря", |list| {
            list.path_mut(&[0x05dc, 0x05dd, 0x36b1, 0x36b2])
                .unwrap()
                .children_mut()
                .unwrap()
                .extend_from_within(..);
        }),
    ];
    for (name, edit) in cases {
        let mut changed = tree.clone();
        edit(changed.path_mut(&[0x0210, 0x7918]).unwrap());
        document.set_tree(&changed);
        let bytes = document.write().unwrap();
        assert_eq!(
            convert(&bytes, "Куб SketchUp").err(),
            Some("Структуру или материалы документа SKP не удалось прочитать полностью."),
            "{name}"
        );
    }
}

#[test]
fn reads_legacy_native_cube_with_one_meter_sides() {
    // corpus/model/box.dae: нативный экспорт куба со стороной 1000 мм.
    let expected = [([0., 0., -1.], [1., 1., 0.])];
    for version in LEGACY_STREAMS {
        check_legacy_boxes(version, "box.skp", &expected);
    }
    for file in ["style-wm-pos-9-7.skp", "style-wm-pos-9-8.skp"] {
        check_legacy_boxes("pairs/make2017-older", file, &expected);
    }
}

#[test]
fn leaves_the_center_of_the_legacy_face_open() {
    // corpus/model/face-with-hole.json: квадрат 1 м с отверстием 0,5 м.
    for version in LEGACY_STREAMS {
        let converted = legacy_preview(version, "face-with-hole.skp");
        let (doc, bin) = glb_document(&converted.glb);
        let meshes = doc["meshes"].as_array().unwrap();
        assert_eq!(meshes.len(), 1, "{version}");
        let center = Vec2::new(0.5, -0.5);
        let mut area = 0.;
        for [a, b, c] in legacy_mesh_triangles(&doc, bin, &meshes[0]) {
            let normal = (b - a).cross(c - a);
            if normal.y < 0. {
                area += normal.length() * 0.5;
            }
            let (a, b, c) = (
                Vec2::new(a.x, a.z),
                Vec2::new(b.x, b.z),
                Vec2::new(c.x, c.z),
            );
            let sides = [(a, b), (b, c), (c, a)].map(|(p, q)| (q - p).perp_dot(center - p));
            assert!(
                !sides.iter().all(|side| *side >= 0.) && !sides.iter().all(|side| *side <= 0.),
                "{version}: треугольник закрыл центр отверстия"
            );
        }
        assert!((area - 0.75).abs() < 1e-6, "{version}: площадь {area}");
    }
}

#[test]
fn places_scaled_and_mirrored_legacy_native_instances() {
    // corpus/model/instance-scaled.json: обычный куб, масштаб ×2 и отражение по X.
    for version in LEGACY_STREAMS {
        check_legacy_boxes(
            version,
            "instance-scaled.skp",
            &[
                ([-1., 0., -3.], [0., 1., -2.]),
                ([0., 0., -1.], [1., 1., 0.]),
                ([2., 0., -1.], [4., 1., 0.]),
            ],
        );
    }
}

#[test]
fn omits_hidden_geometry_on_a_legacy_native_layer() {
    // corpus/model/layers.json: MediumLayer скрыт, BigLayer и LittleLayer видимы.
    for version in LEGACY_STREAMS {
        check_legacy_boxes(
            version,
            "layers.skp",
            &[
                ([0., 0., -1.], [1., 1., 0.]),
                ([2.611179, 0., -0.25], [2.861179, 0.25, 0.]),
            ],
        );
    }
}

#[test]
fn keeps_the_native_line_in_a_legacy_document_without_faces() {
    // corpus/model/single-line.json: ребро от 0 до 1000 мм по X.
    for version in LEGACY_STREAMS {
        let converted = legacy_preview(version, "single-line.skp");
        let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
        let parts = scene["previewParts"].as_array().unwrap();
        assert_eq!(parts.len(), 1, "{version}");
        assert_eq!(parts[0]["primitive"], "lines");
        let (doc, bin) = glb_document(&converted.glb);
        let meshes = doc["meshes"].as_array().unwrap();
        assert_eq!(meshes.len(), 1, "{version}");
        let primitives = meshes[0]["primitives"].as_array().unwrap();
        assert_eq!(primitives.len(), 1, "{version}");
        assert_eq!(primitives[0]["mode"], 1);
        let attribute = &primitives[0]["attributes"]["POSITION"];
        let count = &doc["accessors"][attribute.as_u64().unwrap() as usize]["count"];
        assert_eq!(*count, 2);
        let endpoints = [0, 1].map(|index| Vec3::from(vertex(&doc, bin, attribute, index)));
        assert!(endpoints.contains(&Vec3::ZERO), "{version}: {endpoints:?}");
        assert!(endpoints.contains(&Vec3::X), "{version}: {endpoints:?}");
    }
}

#[test]
fn opens_native_skp_with_only_auxiliary_points_or_guides() {
    let title = "Вспомогательная геометрия SketchUp";
    let mut rejected = Vec::new();
    for version in ["2017", "2026"] {
        for (file, id, kind, expected) in [
            (
                "construction-point.skp",
                "skp-point-4742",
                "point",
                [1000., 3000., -2000.],
            ),
            (
                "guide.skp",
                "skp-guide-4740",
                "guide",
                [1139.498361583704, 0., -1000.],
            ),
        ] {
            let converted = match convert(&fixture(version, file), title) {
                Ok(converted) => converted,
                Err(error) => {
                    rejected.push(format!("{version}/{file}: {error}"));
                    continue;
                }
            };
            let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
            assert_eq!(
                scene["modules"],
                json!([{ "id": "skp-model", "name": title }])
            );
            for key in ["materials", "groups", "previewParts", "panels"] {
                assert_eq!(scene[key], json!([]), "{version}/{file}: {key}");
            }
            let auxiliary = scene["auxiliaryObjects"].as_array().unwrap();
            assert_eq!(auxiliary.len(), 1, "{version}/{file}");
            let item = &auxiliary[0];
            assert_eq!(item["id"], id);
            assert_eq!(item["kind"], kind);
            for (axis, expected) in expected.into_iter().enumerate() {
                assert!((item["positionMm"][axis].as_f64().unwrap() - expected).abs() < 1e-8);
            }
            assert_eq!(scene["bounds"]["min"], item["positionMm"]);
            assert_eq!(scene["bounds"]["max"], item["positionMm"]);
            if kind == "guide" {
                for (axis, expected) in [1., 0., 0.].into_iter().enumerate() {
                    assert_eq!(item["direction"][axis].as_f64().unwrap(), expected);
                }
            } else {
                assert!(item.get("direction").is_none());
            }

            let bytes = &converted.glb;
            assert_eq!(&bytes[..4], b"glTF");
            assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 2);
            assert_eq!(
                u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize,
                bytes.len()
            );
            let json_length = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
            assert_eq!(&bytes[16..20], b"JSON");
            assert_eq!(20 + json_length, bytes.len());
            let doc: Value = serde_json::from_slice(&bytes[20..]).unwrap();
            assert_eq!(
                doc,
                json!({"asset":{"version":"2.0"},"scene":0,"scenes":[{}]})
            );
        }
    }
    assert!(rejected.is_empty(), "{}", rejected.join("\n"));
}

#[test]
fn keeps_native_skp_glb_and_geometry_when_a_tape_point_is_present() {
    let title = "Куб SketchUp";
    for version in ["2017", "2026"] {
        let cube = convert(&fixture(version, "box.skp"), title).unwrap();
        let with_point = convert(&fixture(version, "guide-point-tape.skp"), title).unwrap();
        assert!(with_point.glb == cube.glb, "{version}: GLB куба изменился");
        let original: Value = serde_json::from_slice(&cube.scene_json).unwrap();
        let mut scene: Value = serde_json::from_slice(&with_point.scene_json).unwrap();
        assert!(original.get("auxiliaryObjects").is_none());
        let point = scene
            .as_object_mut()
            .unwrap()
            .remove("auxiliaryObjects")
            .unwrap_or_else(|| panic!("{version}: контрольная точка отсутствует"));
        assert_eq!(
            point,
            json!([{ "id": "skp-point-4849", "kind": "point", "positionMm": [500.0, 0.0, -0.0] }])
        );
        assert_eq!(scene, original, "{version}: метаданные куба изменились");
    }
}

#[test]
fn mixed_skp_bounds_follow_the_mesh_even_when_the_point_is_outside() {
    let bytes = fixture("2026", "guide-point-tape.skp");
    let mut model = Model::parse(&bytes).unwrap();
    let root = model
        .geometry
        .iter_mut()
        .find(|run| run.def_index.is_none())
        .unwrap();
    root.guide_points[0].point_m = [2., 3., 4.];
    let bytes = Document::from_model(&model).unwrap().write().unwrap();
    let converted = convert(&bytes, "Куб SketchUp").unwrap();
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    assert_eq!(
        scene["bounds"],
        json!({ "min": [0., 0., -1000.], "max": [1000., 1000., -0.] })
    );
    assert_eq!(
        scene["auxiliaryObjects"][0]["positionMm"],
        json!([2000., 4000., -3000.])
    );
}

#[test]
fn rejects_native_skp_without_any_geometry_or_auxiliary_objects() {
    for version in ["2017", "2026"] {
        for file in ["empty.skp", "empty-2.skp"] {
            assert_eq!(
                convert(&fixture(version, file), "Пустая модель").err(),
                Some("В файле SKP нет видимых граней или самостоятельных рёбер."),
                "{version}/{file}"
            );
        }
    }
}

#[test]
fn reads_saved_root_section_plane_2017() {
    native_section_preview("2017");
}

#[test]
fn reads_saved_root_section_plane_2026() {
    native_section_preview("2026");
}

fn native_section_preview(version: &str) {
    let source = fixture(version, "section-plane.skp");
    let converted = convert(&source, "Сечение SketchUp")
        .unwrap_or_else(|error| panic!("Сечение SKP {version}: {error}"));
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    let section = &scene["sectionPlane"];
    for (axis, expected) in [0., -1., 0.].into_iter().enumerate() {
        assert!((section["normal"][axis].as_f64().unwrap() - expected).abs() < 1e-8);
    }
    assert!((section["constantMm"].as_f64().unwrap() - 500.).abs() < 1e-6);
    assert_eq!(section["lineColor"], "#000000");
    assert_eq!(section["lineWidthPx"], 3);

    let plain = convert(&fixture(version, "box.skp"), "Куб SketchUp").unwrap();
    let plain_scene: Value = serde_json::from_slice(&plain.scene_json).unwrap();
    assert!(plain_scene.get("sectionPlane").is_none());
    assert_eq!(scene["bounds"], plain_scene["bounds"]);
    assert_eq!(
        scene["previewParts"].as_array().unwrap().len(),
        plain_scene["previewParts"].as_array().unwrap().len(),
    );

    let (doc, bin) = glb_document(&converted.glb);
    let primitive = &doc["meshes"][0]["primitives"][0];
    let position = &primitive["attributes"]["POSITION"];
    let count = doc["accessors"][position.as_u64().unwrap() as usize]["count"]
        .as_u64()
        .unwrap() as usize;
    assert_eq!(count, 36);
    let positions = (0..count).map(|index| vertex(&doc, bin, position, index));
    let y = positions.map(|point| point[1]).collect::<Vec<_>>();
    assert!(y.iter().any(|height| height.abs() < 1e-6));
    assert!(y.iter().any(|height| (height - 1.0).abs() < 1e-6));
}

#[test]
fn saved_root_plane_without_displayed_cuts_keeps_the_whole_model_visible() {
    let mut model = Model::parse(&fixture("2026", "section-plane.skp")).unwrap();
    let rendering = model.rendering.as_mut().unwrap();
    rendering.section_display &= !2;
    rendering.section_fill = Some(true);
    let source = Document::from_model(&model).unwrap().write().unwrap();
    let decoded = Model::parse(&source).unwrap();
    assert!(
        decoded
            .geometry
            .iter()
            .any(|run| run.active_section.is_some())
    );
    assert!(!decoded.rendering.unwrap().section_cuts());
    let converted = convert(&source, "Выключенное сечение").unwrap();
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    assert!(scene.get("sectionPlane").is_none());
    let plain = convert(&fixture("2026", "box.skp"), "Куб SketchUp").unwrap();
    let plain_scene: Value = serde_json::from_slice(&plain.scene_json).unwrap();
    assert_eq!(scene["bounds"], plain_scene["bounds"]);
}

#[test]
fn reads_classic_fill_without_changing_the_root_section_geometry() {
    let mut model = Model::parse(&fixture("2026", "section-plane.skp")).unwrap();
    let plain = Document::from_model(&model).unwrap().write().unwrap();
    let rendering = model.rendering.as_mut().unwrap();
    rendering.section_fill = Some(true);
    rendering.section_fill_color = Some([38, 171, 89, 255]);
    let source = Document::from_model(&model).unwrap().write().unwrap();
    let decoded = Model::parse(&source).unwrap().rendering.unwrap();
    assert_eq!(decoded.section_fill, Some(true));
    assert_eq!(decoded.section_fill_color, Some([38, 171, 89, 255]));

    let baseline = convert(&plain, "Сечение SketchUp").unwrap();
    let filled = convert(&source, "Сечение SketchUp").unwrap();
    assert_eq!(filled.glb, baseline.glb);
    let mut scene: Value = serde_json::from_slice(&filled.scene_json).unwrap();
    let section = scene["sectionPlane"].as_object_mut().unwrap();
    assert_eq!(section.remove("fillColor").unwrap(), "#26AB59");
    let baseline_scene: Value = serde_json::from_slice(&baseline.scene_json).unwrap();
    assert_eq!(scene, baseline_scene);
}

#[test]
fn reads_style_colors_of_a_saved_section_from_native_sketchup_web() {
    let converted = convert(&fixture("pairs/webapp", "box-sec-new.skp"), "Куб SketchUp").unwrap();
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    assert_eq!(scene["sectionPlane"]["fillColor"], "#FEDCBA");
    assert_eq!(scene["sectionPlane"]["lineColor"], "#ABCDEF");
    assert_eq!(scene["sectionPlane"]["lineWidthPx"], 5);
}

#[test]
fn nested_section_is_scoped_to_each_transformed_placement() {
    let native = Model::parse(&fixture("2026", "section-plane.skp")).unwrap();
    let mut section = native
        .geometry
        .iter()
        .find_map(|run| run.sections.first())
        .unwrap()
        .clone();
    section.plane = [1., 0., 0., -0.2 * skpwright::INCH];
    let mut source = model();
    source.rendering = native.rendering;
    source.rendering.as_mut().unwrap().section_fill = Some(false);
    let root = &mut source.geometry[1];
    root.placed[0].transform[0] = 2.;
    root.mesh = box_mesh(0.5, 0.04, 0.4);
    for point in &mut root.mesh.vertices {
        point[0] += 2.;
    }
    source.geometry[0].sections.push(section.clone());

    for stream in [false, true] {
        let write = |source: &Model| {
            if stream {
                StreamDocument::from_model(source, Release::R2017)
                    .unwrap()
                    .write()
            } else {
                Document::from_model(source).unwrap().write().unwrap()
            }
        };
        source.geometry[0].active_section = None;
        let whole = convert(&write(&source), "Вложенное сечение").unwrap();
        source.geometry[0].active_section = Some(section.pid);
        let cut = convert(&write(&source), "Вложенное сечение").unwrap();
        assert_eq!(cut.glb, whole.glb);
        let mut scene: Value = serde_json::from_slice(&cut.scene_json).unwrap();
        let planes = scene
            .as_object_mut()
            .unwrap()
            .remove("groupSectionPlanes")
            .expect("Область сечения не передана");
        let planes = planes.as_array().unwrap();
        let groups = scene["groups"].as_array().unwrap();
        assert_eq!(planes.len(), 2);
        assert_eq!(groups.len(), 2);
        assert_eq!(scene["previewParts"].as_array().unwrap().len(), 3);
        for (index, (normal, offset)) in [(1., -400.), (-1., 550.)].into_iter().enumerate() {
            let plane = &planes[index];
            assert_eq!(plane["groupId"], groups[index]["id"]);
            assert_eq!(plane["normal"], serde_json::json!([normal, 0., 0.]));
            assert!((plane["constantMm"].as_f64().unwrap() - offset).abs() < 1e-8);
            assert!(plane.get("fillColor").is_none());
        }
        assert_eq!(
            scene,
            serde_json::from_slice::<Value>(&whole.scene_json).unwrap()
        );
    }
}

fn check_nested_fill(include_root: bool) {
    let standard = Model::parse(&fixture("2026", "section-plane.skp")).unwrap();
    let mut source = model();
    source.rendering = standard.rendering;
    let rendering = source.rendering.as_mut().unwrap();
    rendering.section_fill = Some(false);
    rendering.section_cut_color = [0x12, 0x34, 0x56, 255];
    rendering.section_cut_width = 4;

    let definition = &mut source.geometry[0];
    definition.sections.push(skpwright::SectionPlane {
        pid: 901,
        plane: [1., 0., 0., -0.2 * skpwright::INCH],
        ..Default::default()
    });
    definition.active_section = Some(901);
    let root = &mut source.geometry[1];
    root.placed[0].transform[0] = 2.;
    root.mesh = box_mesh(0.5, 0.04, 0.4);
    for point in &mut root.mesh.vertices {
        point[0] += 2.;
    }
    if include_root {
        root.sections.push(skpwright::SectionPlane {
            pid: 902,
            plane: [0., 0., -1., 0.25 * skpwright::INCH],
            ..Default::default()
        });
        root.active_section = Some(902);
    }

    let write = |source: &Model| Document::from_model(source).unwrap().write().unwrap();
    let control = convert(&write(&source), "Заливка вложенных сечений").unwrap();
    let rendering = source.rendering.as_mut().unwrap();
    rendering.section_fill = Some(true);
    rendering.section_fill_color = Some([0x26, 0xAB, 0x59, 255]);
    let bytes = write(&source);
    let saved = Model::parse(&bytes).unwrap();
    assert_eq!(
        saved.rendering.unwrap().section_fill_color,
        Some([0x26, 0xAB, 0x59, 255])
    );
    let filled = convert(&bytes, "Заливка вложенных сечений").unwrap();
    assert_eq!(filled.glb, control.glb);

    let mut scene: Value = serde_json::from_slice(&filled.scene_json).unwrap();
    let group_ids: Vec<_> = scene["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| group["id"].clone())
        .collect();
    let scoped = scene["groupSectionPlanes"].as_array_mut().unwrap();
    assert_eq!(group_ids.len(), 2);
    assert_eq!(scoped.len(), group_ids.len());
    for (index, (normal, offset)) in [(1., -400.), (-1., 550.)].into_iter().enumerate() {
        let plane = &mut scoped[index];
        assert_eq!(plane["groupId"], group_ids[index]);
        assert_eq!(plane["normal"], serde_json::json!([normal, 0., 0.]));
        assert!((plane["constantMm"].as_f64().unwrap() - offset).abs() < 1e-8);
        assert_eq!(plane["lineColor"], "#123456");
        assert_eq!(plane["lineWidthPx"], 4);
        assert_eq!(
            plane.as_object_mut().unwrap().remove("fillColor").unwrap(),
            "#26AB59"
        );
    }
    if include_root {
        let plane = &mut scene["sectionPlane"];
        assert_eq!(plane["normal"], serde_json::json!([0., -1., 0.]));
        assert!((plane["constantMm"].as_f64().unwrap() - 250.).abs() < 1e-8);
        assert!(plane.get("groupId").is_none());
        assert_eq!(
            plane.as_object_mut().unwrap().remove("fillColor").unwrap(),
            "#26AB59"
        );
    } else {
        assert!(scene.get("sectionPlane").is_none());
    }
    assert_eq!(scene["previewParts"].as_array().unwrap().len(), 3);
    assert_eq!(
        scene,
        serde_json::from_slice::<Value>(&control.scene_json).unwrap()
    );
}

#[test]
fn reads_filled_nested_sections_without_changing_the_glb() {
    check_nested_fill(false);
}

#[test]
fn reads_filled_nested_and_root_sections_without_changing_the_glb() {
    check_nested_fill(true);
}

#[test]
fn imports_native_image_2017() {
    native_image_preview("2017");
}

#[test]
fn imports_native_image_2026() {
    native_image_preview("2026");
}

fn native_image_preview(version: &str) {
    let source = fixture(version, "image.skp");
    let converted = convert(&source, "Изображение SketchUp")
        .unwrap_or_else(|error| panic!("Вставка SKP {version}: {error}"));
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    assert!(scene["panels"].as_array().unwrap().is_empty());
    let parts = scene["previewParts"].as_array().unwrap();
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0]["role"], "component");
    assert_eq!(parts[0]["appearanceEditable"], false);
    assert!(parts[0].get("production").is_none());
    for (bound, coordinates) in [("min", [0., 0., -1000.]), ("max", [1000., 0., 0.])] {
        for (axis, expected) in coordinates.into_iter().enumerate() {
            let part = parts[0][bound][axis].as_f64().unwrap();
            let world = scene["bounds"][bound][axis].as_f64().unwrap();
            assert!((part - expected).abs() < 0.02, "{part} != {expected}");
            assert_eq!(part, world);
        }
    }

    let (gltf, bin) = glb_document(&converted.glb);
    assert_eq!(gltf["images"].as_array().unwrap().len(), 1);
    assert_eq!(gltf["images"][0]["mimeType"], "image/png");
    let image_view =
        &gltf["bufferViews"][gltf["images"][0]["bufferView"].as_u64().unwrap() as usize];
    let offset = image_view["byteOffset"].as_u64().unwrap() as usize;
    let length = image_view["byteLength"].as_u64().unwrap() as usize;
    let model = Model::parse(&source).unwrap();
    let source_png = model
        .materials
        .iter()
        .find_map(|material| match material {
            Material::Textured {
                name, image_bytes, ..
            } if name == "Image1" => image_bytes.as_deref(),
            _ => None,
        })
        .expect("Вставленное изображение содержит исходный PNG");
    assert_eq!(length, 1059);
    assert_eq!(&bin[offset..offset + length], source_png);
    assert_eq!(gltf["materials"][0]["alphaMode"], "BLEND");
    assert_eq!(gltf["textures"][0]["source"], 0);
    let sampler = &gltf["samplers"][gltf["textures"][0]["sampler"].as_u64().unwrap() as usize];
    assert_eq!(sampler["wrapS"], 33071);
    assert_eq!(sampler["wrapT"], 33071);

    let node = gltf["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["extras"]["partId"] == parts[0]["id"])
        .unwrap();
    let primitives = gltf["meshes"][node["mesh"].as_u64().unwrap() as usize]["primitives"]
        .as_array()
        .unwrap();
    assert!(!primitives.is_empty());
    for primitive in primitives {
        assert_eq!(primitive["mode"], 4);
        let attributes = &primitive["attributes"];
        let accessor = &gltf["accessors"][attributes["TEXCOORD_0"].as_u64().unwrap() as usize];
        assert_eq!(accessor["count"], 6);
        let view = &gltf["bufferViews"][accessor["bufferView"].as_u64().unwrap() as usize];
        let at = view["byteOffset"].as_u64().unwrap() as usize;
        for (index, uv) in bin[at..at + 48].chunks_exact(8).enumerate() {
            let [x, _, z] = vertex(&gltf, bin, &attributes["POSITION"], index);
            let u = f32::from_le_bytes(uv[..4].try_into().unwrap());
            let v = f32::from_le_bytes(uv[4..].try_into().unwrap());
            assert!((u - x).abs() < 1e-5, "{u} != {x}");
            assert!((v - (1. + z)).abs() < 1e-5, "{v} != {}", 1. + z);
        }
    }
}

#[test]
fn places_images_inside_a_mirrored_group_and_respects_visibility() {
    let mut source = Model::parse(&fixture("2026", "image.skp")).unwrap();
    let root = source
        .geometry
        .iter_mut()
        .find(|run| run.def_index.is_none())
        .unwrap();
    let image = root.images.pop().unwrap();
    let mut placement = placed(2.5, -1., 0);
    placement.defref = 20_000;
    placement.is_group = true;
    root.placed.push(placement);

    let mut hidden = image.clone();
    hidden.pid = 20_001;
    hidden.hidden = true;
    hidden.transform[9] += 10. * skpwright::INCH;
    let mut on_hidden_layer = image.clone();
    on_hidden_layer.pid = 20_002;
    on_hidden_layer.layer = 20;
    on_hidden_layer.transform[9] += 20. * skpwright::INCH;
    source.layer_links.push((20, source.layers.len()));
    source.layers.push(Layer {
        name: "Скрытый рисунок".into(),
        visible: false,
        rgba: [255; 4],
    });
    source
        .definition_links
        .push((20_000, source.definitions.len()));
    source.definitions.push(Definition {
        name: "Группа с рисунком".into(),
        kind: DefinitionKind::Group,
        map_index: Some(20_000),
        ..Default::default()
    });
    source.geometry.push(GeometryRun {
        def_index: Some(20_000),
        images: vec![image, hidden, on_hidden_layer],
        ..Default::default()
    });
    let bytes = Document::from_model(&source).unwrap().write().unwrap();
    let converted = convert(&bytes, "Группа с рисунком").unwrap();
    let scene: Value = serde_json::from_slice(&converted.scene_json).unwrap();
    let parts = scene["previewParts"].as_array().unwrap();
    assert_eq!(parts.len(), 1);
    let group = &scene["groups"][0];
    assert_eq!(scene["groups"].as_array().unwrap().len(), 1);
    assert_eq!(parts[0]["groupId"], group["id"]);
    // Зеркальное размещение родительской группы отражает рисунок от X=2500 мм.
    assert!((parts[0]["min"][0].as_f64().unwrap() - 1500.).abs() < 0.02);
    assert!((parts[0]["max"][0].as_f64().unwrap() - 2500.).abs() < 0.02);
    assert!(parts[0].get("production").is_none());
}

#[test]
fn limits_total_visited_image_placements() {
    let mut source = Model::parse(&fixture("2026", "image.skp")).unwrap();
    let root = source
        .geometry
        .iter_mut()
        .find(|run| run.def_index.is_none())
        .unwrap();
    let mut hidden = root.images[0].clone();
    hidden.hidden = true;
    root.images.extend((20_000..26_000).map(|pid| {
        let mut placement = hidden.clone();
        placement.pid = pid;
        placement
    }));
    let bytes = Document::from_model(&source).unwrap().write().unwrap();
    assert_eq!(
        convert(&bytes, "Лимит рисунков").err(),
        Some("Слишком много размещений SKP."),
    );
}

fn corner_normals(document: &Value, bin: &[u8], point: Vec3) -> Vec<Vec3> {
    let mut result = Vec::new();
    for mesh in document["meshes"].as_array().unwrap() {
        for primitive in mesh["primitives"].as_array().unwrap() {
            let position = &primitive["attributes"]["POSITION"];
            let count = document["accessors"][position.as_u64().unwrap() as usize]["count"]
                .as_u64()
                .unwrap() as usize;
            let normal = &primitive["attributes"]["NORMAL"];
            for index in 0..count {
                if Vec3::from(vertex(document, bin, position, index)).distance(point) < 1e-6 {
                    result.push(Vec3::from(vertex(document, bin, normal, index)));
                }
            }
        }
    }
    result
}

fn wedge(smooth: bool) -> Mesh {
    let vertices = vec![[0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [0., 0., 1.]];
    let faces = [([0, 1, 2], [0., 0., 1.]), ([1, 0, 3], [0., 1., 0.])]
        .into_iter()
        .map(|(outer, normal)| MeshFace {
            outer: outer.to_vec(),
            normal,
            ..Default::default()
        })
        .collect();
    let edges = [(0, 1), (1, 2), (2, 0), (0, 3), (3, 1)]
        .into_iter()
        .map(|(v0, v1)| MeshEdge {
            v0,
            v1,
            soft: (v0, v1) == (0, 1),
            smooth: smooth && (v0, v1) == (0, 1),
            ..Default::default()
        })
        .collect();
    Mesh {
        vertices,
        faces,
        edges,
        ..Default::default()
    }
}

fn wedge_preview(mesh: Mesh) -> Vec<u8> {
    let source = Model {
        geometry: vec![GeometryRun {
            mesh,
            ..Default::default()
        }],
        ..Default::default()
    };
    let bytes = StreamDocument::from_model(&source, Release::R2017)
        .unwrap()
        .write();
    convert(&bytes, "Угол").unwrap().glb
}

fn has_normal(normals: &[Vec3], expected: Vec3) -> bool {
    normals
        .iter()
        .any(|normal| normal.distance(expected) < 1e-6)
}

#[test]
fn smooth_joins_only_the_two_corners_on_the_marked_edge() {
    let raw = wedge_preview(wedge(true));
    let (doc, bin) = glb_document(&raw);
    for shared in [Vec3::ZERO, Vec3::X] {
        let normals = corner_normals(&doc, bin, shared);
        let expected = (Vec3::Y - Vec3::Z).normalize();
        assert_eq!(normals.len(), 2);
        assert!(
            normals.iter().all(|n| n.distance(expected) < 1e-6),
            "{normals:?}"
        );
    }
    assert_eq!(corner_normals(&doc, bin, -Vec3::Z), vec![Vec3::Y]);
    assert_eq!(corner_normals(&doc, bin, Vec3::Y), vec![-Vec3::Z]);

    let hard = wedge_preview(wedge(false));
    let (doc, bin) = glb_document(&hard);
    let normals = corner_normals(&doc, bin, Vec3::ZERO);
    assert!(
        has_normal(&normals, Vec3::Y) && has_normal(&normals, -Vec3::Z),
        "{normals:?}"
    );
}

#[test]
fn smooth_fan_is_transitive_at_only_the_shared_corner() {
    let mut mesh = wedge(true);
    mesh.vertices.push([0., 1., 1.]);
    mesh.faces.push(MeshFace {
        outer: vec![3, 0, 4],
        normal: [1., 0., 0.],
        ..Default::default()
    });
    mesh.edges
        .iter_mut()
        .find(|edge| (edge.v0, edge.v1) == (0, 3))
        .unwrap()
        .smooth = true;
    mesh.edges.extend([(0, 4), (4, 3)].map(|(v0, v1)| MeshEdge {
        v0,
        v1,
        ..Default::default()
    }));
    let raw = wedge_preview(mesh);
    let (doc, bin) = glb_document(&raw);
    for (point, expected, count) in [
        (Vec3::ZERO, Vec3::new(1., 1., -1.).normalize(), 3),
        (Vec3::X, (Vec3::Y - Vec3::Z).normalize(), 2),
        (Vec3::Y, (Vec3::X - Vec3::Z).normalize(), 2),
    ] {
        let actual = corner_normals(&doc, bin, point);
        assert_eq!(actual.len(), count);
        assert!(
            actual.iter().all(|n| n.distance(expected) < 1e-6),
            "{actual:?}"
        );
    }
}

#[test]
fn hidden_faces_do_not_contribute_and_nonmanifold_edges_stay_flat() {
    let mut hidden = wedge(true);
    hidden.faces[1].hidden = true;
    let raw = wedge_preview(hidden);
    let (doc, bin) = glb_document(&raw);
    assert_eq!(corner_normals(&doc, bin, Vec3::ZERO), vec![Vec3::Y]);

    let mut nonmanifold = wedge(true);
    nonmanifold.vertices.push([0., -1., 0.]);
    nonmanifold.faces.push(MeshFace {
        outer: vec![0, 1, 4],
        normal: [0., 0., -1.],
        ..Default::default()
    });
    nonmanifold
        .edges
        .extend([(1, 4), (4, 0)].map(|(v0, v1)| MeshEdge {
            v0,
            v1,
            ..Default::default()
        }));
    for third_hidden in [false, true] {
        let mut mesh = nonmanifold.clone();
        mesh.faces[2].hidden = third_hidden;
        let raw = wedge_preview(mesh);
        let (doc, bin) = glb_document(&raw);
        let normals = corner_normals(&doc, bin, Vec3::ZERO);
        assert_eq!(normals.len(), if third_hidden { 2 } else { 3 });
        assert!(
            has_normal(&normals, Vec3::Y) && has_normal(&normals, -Vec3::Z),
            "{normals:?}"
        );
        assert_eq!(has_normal(&normals, -Vec3::Y), !third_hidden);
    }
}

#[test]
fn smooth_normals_keep_inverse_transpose_and_back_side_orientation() {
    let mut source = model();
    let mut mesh = wedge(true);
    for face in &mut mesh.faces {
        face.back_material = Some(1);
    }
    source.geometry[0].mesh = mesh;
    source.geometry[1].placed.truncate(1);
    source.geometry[1].placed[0].transform[0] = -2.;
    source.geometry[1].placed[0].transform[4] = 3.;
    source.geometry[1].placed[0].transform[8] = 4.;
    let bytes = StreamDocument::from_model(&source, Release::R2017)
        .unwrap()
        .write();
    let raw = convert(&bytes, "Зеркальный угол").unwrap().glb;
    let (doc, bin) = glb_document(&raw);
    let normal = Vec3::new(0., 0.6, -0.8);
    for corner in [Vec3::ZERO, Vec3::new(-2., 0., 0.)] {
        let actual = corner_normals(&doc, bin, corner);
        assert_eq!(actual.len(), 4);
        assert_eq!(
            actual.iter().filter(|n| n.distance(normal) < 1e-6).count(),
            2,
            "{actual:?}"
        );
        assert_eq!(
            actual.iter().filter(|n| n.distance(-normal) < 1e-6).count(),
            2,
            "{actual:?}"
        );
    }
}

#[test]
fn native_pero_edge_18272_joins_the_endpoint_normals() {
    let Some(path) = std::env::var_os("BAZIS_SKP_SMOOTH_TEST_FILE") else {
        return;
    };
    let bytes = std::fs::read(path).unwrap();
    let out = convert(&bytes, "Проверка сглаживания").unwrap();
    let (doc, bin) = glb_document(&out.glb);
    let scene: Value = serde_json::from_slice(&out.scene_json).unwrap();
    let group = scene["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|value| value["id"].as_str().filter(|id| id.ends_with("-18409")))
        .unwrap();
    let end_points = [
        Vec3::new(0.09925, 0.259, -0.128),
        Vec3::new(0.09925, 0.244, -0.128),
    ];
    let planes = [
        Vec3::new(-0.9937122, 0., -0.1119645),
        Vec3::new(-0.9937122, 0., 0.1119645),
    ];
    let mut normals = [[Vec::new(), Vec::new()], [Vec::new(), Vec::new()]];
    for node in doc["nodes"].as_array().unwrap() {
        if node["extras"]["groupId"].as_str() != Some(group) || node["mesh"].is_null() {
            continue;
        }
        let mesh = &doc["meshes"][node["mesh"].as_u64().unwrap() as usize];
        for primitive in mesh["primitives"].as_array().unwrap() {
            let positions = &primitive["attributes"]["POSITION"];
            let count = doc["accessors"][positions.as_u64().unwrap() as usize]["count"]
                .as_u64()
                .unwrap() as usize;
            let field = &primitive["attributes"]["NORMAL"];
            for index in (0..count).step_by(3) {
                let p = [index, index + 1, index + 2]
                    .map(|i| Vec3::from(vertex(&doc, bin, positions, i)));
                let geometric = (p[1] - p[0]).cross(p[2] - p[0]).normalize();
                let Some(side) = planes
                    .iter()
                    .position(|plane| geometric.distance(*plane) < 1e-4)
                else {
                    continue;
                };
                for (offset, candidate) in p.into_iter().enumerate() {
                    if let Some(endpoint) = end_points
                        .iter()
                        .position(|point| candidate.distance(*point) < 2e-6)
                    {
                        normals[endpoint][side].push(Vec3::from(vertex(
                            &doc,
                            bin,
                            field,
                            index + offset,
                        )));
                    }
                }
            }
        }
    }
    for [left, right] in normals {
        assert!(
            !left.is_empty() && !right.is_empty(),
            "Не найдены обе видимые грани ребра 18272."
        );
        assert!(
            left.iter()
                .any(|n| right.iter().any(|m| n.distance(*m) < 1e-5)),
            "Разрыв нормалей на сглаженном ребре 18272: {left:?} / {right:?}"
        );
    }
}

#[test]
fn imports_visible_components_in_both_containers_with_stable_pick_ids() {
    let model = model();
    let old = StreamDocument::from_model(&model, Release::R2017)
        .unwrap()
        .write();
    let modern = Document::from_model(&model).unwrap().write().unwrap();
    for source in [old, modern] {
        let out = convert(&source, "Набор фасадов").unwrap();
        let repeat = convert(&source, "Набор фасадов").unwrap();
        assert_eq!(repeat.scene_json, out.scene_json);
        assert_eq!(repeat.glb, out.glb);
        let scene: Value = serde_json::from_slice(&out.scene_json).unwrap();
        let (gltf, bin) = glb_document(&out.glb);
        assert_eq!(scene["name"], "Набор фасадов");
        assert_eq!(scene["units"], "mm");
        assert_eq!(scene["panels"].as_array().unwrap().len(), 0);
        assert_eq!(scene["groups"].as_array().unwrap().len(), 2);
        let parts = scene["previewParts"].as_array().unwrap();
        assert_eq!(parts.len(), 2, "{scene}");
        assert_ne!(parts[0]["id"], parts[1]["id"]);
        assert!(parts.iter().all(|p| p["appearanceEditable"] == true));
        assert!((scene["bounds"]["max"][0].as_f64().unwrap() - 750.).abs() < 0.001);
        assert!((scene["bounds"]["max"][1].as_f64().unwrap() - 400.).abs() < 0.001);
        assert!(gltf["buffers"][0].get("uri").is_none());
        for node in gltf["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n.get("mesh").is_some())
        {
            assert!(parts.iter().any(|p| p["id"] == node["extras"]["partId"]));
            let mesh_idx = node["mesh"].as_u64().unwrap() as usize;
            let primitive = &gltf["meshes"][mesh_idx]["primitives"][0];
            let attr = &primitive["attributes"];
            let p = vertex(&gltf, bin, &attr["POSITION"], 0);
            let q = vertex(&gltf, bin, &attr["POSITION"], 1);
            let r = vertex(&gltf, bin, &attr["POSITION"], 2);
            let n = vertex(&gltf, bin, &attr["NORMAL"], 0);
            let u = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
            let v = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
            let dot = (u[1] * v[2] - u[2] * v[1]) * n[0]
                + (u[2] * v[0] - u[0] * v[2]) * n[1]
                + (u[0] * v[1] - u[1] * v[0]) * n[2];
            assert!(
                dot > 0.,
                "triangle winding must agree with normal, including mirrored instance"
            );
        }
    }
}

#[test]
fn places_loose_visible_edges_inside_components_without_duplicating_face_edges() {
    let mut source = model();
    let parent = &mut source.geometry[0];
    parent
        .mesh
        .vertices
        .extend([[0.5, 0.1, 0.2], [0.5, 0.3, 0.2]]);
    parent.mesh.edges.push(MeshEdge {
        v0: 8,
        v1: 9,
        ..Default::default()
    });
    let mut child = placed(0.1, 1., 0);
    child.defref = 2;
    child.is_group = true;
    parent.placed.push(child);
    source.definitions.push(Definition {
        name: "Вложенный эскиз".into(),
        kind: DefinitionKind::Group,
        map_index: Some(2),
        ..Default::default()
    });
    source.definition_links.push((2, 1));
    source.geometry.insert(
        1,
        GeometryRun {
            def_index: Some(2),
            mesh: Mesh {
                vertices: vec![
                    [0., 0.1, 0.5],
                    [0.2, 0.1, 0.6],
                    [1., 0., 0.],
                    [2., 0., 0.],
                    [3., 0., 0.],
                ],
                edges: vec![
                    MeshEdge {
                        v0: 0,
                        v1: 1,
                        ..Default::default()
                    },
                    MeshEdge {
                        v0: 0,
                        v1: 2,
                        hidden: true,
                        ..Default::default()
                    },
                    MeshEdge {
                        v0: 0,
                        v1: 3,
                        layer: 1,
                        ..Default::default()
                    },
                    MeshEdge {
                        v0: 0,
                        v1: 4,
                        soft: true,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
            ..Default::default()
        },
    );
    let bytes = Document::from_model(&source).unwrap().write().unwrap();
    source.geometry[0].mesh.edges.last_mut().unwrap().hidden = true;
    source.geometry[1].mesh.edges[0].hidden = true;
    let unmodified = Document::from_model(&source).unwrap().write().unwrap();
    let baseline: Value =
        serde_json::from_slice(&convert(&unmodified, "Модель").unwrap().scene_json).unwrap();
    let out = convert(&bytes, "Модель").unwrap();
    let scene: Value = serde_json::from_slice(&out.scene_json).unwrap();
    let (doc, bin) = glb_document(&out.glb);
    let parts = scene["previewParts"].as_array().unwrap();
    let surfaces: Vec<_> = parts
        .iter()
        .filter(|part| part["primitive"].is_null())
        .collect();
    assert_eq!(
        surfaces,
        baseline["previewParts"]
            .as_array()
            .unwrap()
            .iter()
            .collect::<Vec<_>>()
    );
    let lines: Vec<_> = parts
        .iter()
        .filter(|part| part["primitive"] == "lines")
        .collect();
    assert_eq!(lines.len(), 4);
    for (line, expected) in lines.into_iter().zip([
        [[0.5, 0.2, -0.1], [0.5, 0.2, -0.3]],
        [[0.1, 0.5, -0.1], [0.3, 0.6, -0.1]],
        [[0.25, 0.2, -0.1], [0.25, 0.2, -0.3]],
        [[0.65, 0.5, -0.1], [0.45, 0.6, -0.1]],
    ]) {
        assert_eq!(line["appearanceEditable"], false);
        let group = scene["groups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| group["id"] == line["groupId"])
            .unwrap();
        assert_eq!(group["parentId"].is_string(), expected[0][1] == 0.5);
        let node = doc["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|node| node["extras"]["partId"] == line["id"])
            .unwrap();
        let primitive = &doc["meshes"][node["mesh"].as_u64().unwrap() as usize]["primitives"][0];
        assert_eq!(primitive["mode"], 1);
        let position = &primitive["attributes"]["POSITION"];
        assert_eq!(
            doc["accessors"][position.as_u64().unwrap() as usize]["count"],
            2
        );
        let actual = [0, 1].map(|index| Vec3::from(vertex(&doc, bin, position, index)));
        let expected = expected.map(Vec3::from);
        assert!(
            (actual[0].distance(expected[0]) < 1e-6 && actual[1].distance(expected[1]) < 1e-6)
                || (actual[0].distance(expected[1]) < 1e-6
                    && actual[1].distance(expected[0]) < 1e-6),
            "{actual:?} != {expected:?}"
        );
    }
}

#[test]
fn rejects_unknown_container_and_oversized_input() {
    assert!(
        convert(b"plain text", "test")
            .err()
            .unwrap()
            .to_lowercase()
            .contains("формат")
    );
    let formerly_oversized = vec![0; 32 * 1024 * 1024 + 1];
    assert!(
        convert(&formerly_oversized, "test")
            .err()
            .unwrap()
            .contains("Формат")
    );
    assert_eq!(INPUT_LIMIT, 250 * 1024 * 1024);
}

#[test]
fn keeps_transparent_materials_and_protects_their_parts_from_decor() {
    let mut model = model();
    model.materials[0] = Material::Solid {
        name: "Стекло серое".into(),
        rgba: [160, 170, 180, 255],
        opacity: 0.4,
        colorize_type: 0,
    };
    let bytes = Document::from_model(&model).unwrap().write().unwrap();
    let output = convert(&bytes, "Фасады").unwrap();
    let metadata: Value = serde_json::from_slice(&output.scene_json).unwrap();
    assert!(
        metadata["previewParts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["appearanceEditable"] == false)
    );
    let (glb, _) = glb_document(&output.glb);
    for material in glb["materials"].as_array().unwrap() {
        assert_eq!(material["alphaMode"], "BLEND");
        assert!(
            (material["pbrMetallicRoughness"]["baseColorFactor"][3]
                .as_f64()
                .unwrap()
                - 0.4)
                .abs()
                < 1e-6
        );
    }
}

#[test]
fn cli_errors_are_one_line_without_paths() {
    let missing =
        std::env::temp_dir().join(format!("pero-inexistent-input-{}.skp", std::process::id()));
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_pero-skp-import"))
        .arg(&missing)
        .args(["output.glb", "output.json", "Fixture"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let message = String::from_utf8(output.stderr).unwrap();
    assert!(message.starts_with("SKP: "));
    assert_eq!(message.lines().count(), 1);
    assert!(!message.contains("pero-inexistent-input"));
}

fn float_attribute<const N: usize>(
    document: &Value,
    bin: &[u8],
    accessor: &Value,
    index: usize,
) -> [f32; N] {
    let idx = accessor.as_u64().unwrap() as usize;
    let a = &document["accessors"][idx];
    let v = &document["bufferViews"][a["bufferView"].as_u64().unwrap() as usize];
    let offset = v["byteOffset"].as_u64().unwrap() as usize + index * N * 4;
    std::array::from_fn(|i| {
        f32::from_le_bytes(bin[offset + i * 4..offset + i * 4 + 4].try_into().unwrap())
    })
}

#[test]
fn imports_native_projective_pin_one_2017() {
    native_projective_preview(
        "2017",
        "pin-one.skp",
        [-0.0744818684, 0.4540414696],
        1.0804758608,
    );
}

#[test]
fn imports_native_projective_pin_one_2026() {
    native_projective_preview(
        "2026",
        "pin-one.skp",
        [-0.0744818684, 0.4540414696],
        1.0804758608,
    );
}

#[test]
fn imports_native_projective_pin_fixed_distort_2017() {
    native_projective_preview(
        "2017",
        "pin-fixed-distort.skp",
        [-0.1291428571, 0.1291428571],
        0.5741469816,
    );
}

#[test]
fn imports_native_projective_pin_fixed_distort_2026() {
    native_projective_preview(
        "2026",
        "pin-fixed-distort.skp",
        [-0.1291428571, 0.1291428571],
        0.5741469816,
    );
}

fn native_projective_preview(version: &str, name: &str, center_uv: [f32; 2], center_q: f32) {
    let source = fixture(version, name);
    let preview = convert(&source, "Проективная текстура SketchUp")
        .unwrap_or_else(|error| panic!("{version}/{name}: {error}"));
    let scene: Value = serde_json::from_slice(&preview.scene_json).unwrap();
    for (bound, coordinates) in [("min", [0., 0., -1000.]), ("max", [1000., 0., 0.])] {
        for (axis, expected) in coordinates.into_iter().enumerate() {
            let actual = scene["bounds"][bound][axis].as_f64().unwrap();
            assert!((actual - expected).abs() < 0.02, "{actual} != {expected}");
        }
    }
    assert!(scene["panels"].as_array().unwrap().is_empty());

    let (doc, bin) = glb_document(&preview.glb);
    assert_eq!(doc["images"].as_array().unwrap().len(), 1);
    assert_eq!(doc["images"][0]["mimeType"], "image/jpeg");
    let image_view = &doc["bufferViews"][doc["images"][0]["bufferView"].as_u64().unwrap() as usize];
    let image_offset = image_view["byteOffset"].as_u64().unwrap() as usize;
    let image_length = image_view["byteLength"].as_u64().unwrap() as usize;
    let model = Model::parse(&source).unwrap();
    let original = model
        .materials
        .iter()
        .find_map(|material| match material {
            Material::Textured {
                name, image_bytes, ..
            } if name == "[Wood Floor Light]" => image_bytes.as_deref(),
            _ => None,
        })
        .unwrap();
    assert_eq!(image_length, 17984);
    assert_eq!(&bin[image_offset..image_offset + image_length], original);

    let surfaces: Vec<_> = doc["meshes"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|mesh| mesh["primitives"].as_array().unwrap())
        .filter(|primitive| primitive["mode"] == 4)
        .collect();
    assert_eq!(surfaces.len(), 2);
    let plain = &surfaces[0]["attributes"];
    assert_eq!(vertex(&doc, bin, &plain["NORMAL"], 0), [0., -1., 0.]);
    assert!(plain.get("_PERO_Q").is_none());
    assert!(plain.get("_PERO_FACE").is_none());
    let textured = surfaces[1];
    let material = &doc["materials"][textured["material"].as_u64().unwrap() as usize];
    assert_eq!(
        material["pbrMetallicRoughness"]["baseColorTexture"]["index"],
        0
    );
    let attrs = &textured["attributes"];
    assert_eq!(vertex(&doc, bin, &attrs["NORMAL"], 0), [0., 1., 0.]);
    let q_entry = &doc["accessors"][attrs["_PERO_Q"].as_u64().unwrap() as usize];
    assert_eq!(q_entry["type"], "SCALAR");
    assert_eq!(q_entry["componentType"], 5126);
    assert_eq!(q_entry["count"], 6);
    let face_accessor = attrs["_PERO_FACE"]
        .as_u64()
        .unwrap_or_else(|| panic!("{version}/{name}: GLB не сохраняет группу исходной грани"));
    let face_entry = &doc["accessors"][face_accessor as usize];
    assert_eq!(face_entry["type"], "SCALAR");
    assert_eq!(face_entry["componentType"], 5126);
    assert_eq!(face_entry["count"], 6);
    let face_ids =
        (0..6).map(|index| float_attribute::<1>(&doc, bin, &attrs["_PERO_FACE"], index)[0]);
    let face_id = face_ids.clone().next().unwrap();
    assert!(face_id > 0. && face_id.fract() == 0. && face_id <= 16_777_216.);
    assert!(face_ids.into_iter().all(|id| id == face_id));

    let mut center_samples = 0;
    for triangle in [0, 3] {
        let [a, b, c] = [triangle, triangle + 1, triangle + 2].map(|index| {
            let [x, _, z] = vertex(&doc, bin, &attrs["POSITION"], index);
            Vec2::new(x, z)
        });
        let signed_area = (b - a).perp_dot(c - a);
        let from_a = Vec2::new(0.5, -0.5) - a;
        let weight_b = from_a.perp_dot(c - a) / signed_area;
        let weight_c = (b - a).perp_dot(from_a) / signed_area;
        let weights = [1. - weight_b - weight_c, weight_b, weight_c];
        if weights.iter().any(|weight| *weight < -1e-6) {
            continue;
        }
        let mut weighted_q = 0.;
        let mut weighted_uvq = Vec2::ZERO;
        for (corner, weight) in weights.into_iter().enumerate() {
            let [q] = float_attribute(&doc, bin, &attrs["_PERO_Q"], triangle + corner);
            let uv = Vec2::from_array(float_attribute(
                &doc,
                bin,
                &attrs["TEXCOORD_0"],
                triangle + corner,
            ));
            weighted_q += weight * q;
            weighted_uvq += weight * q * uv;
        }
        let uv = weighted_uvq / weighted_q;
        assert!((weighted_q - center_q).abs() < 1e-6, "Q = {weighted_q}");
        assert!((uv.x - center_uv[0]).abs() < 1e-6, "U = {}", uv.x);
        assert!((1. - uv.y - center_uv[1]).abs() < 1e-6, "V = {}", 1. - uv.y);
        center_samples += 1;
    }
    assert!(center_samples > 0);
}

#[test]
fn preserves_ordinary_texture_mapping_with_native_pin_roundoff() {
    for version in ["2017", "2026"] {
        let preview = convert(&fixture(version, "texture-rot45.skp"), "Поворот текстуры").unwrap();
        let (doc, bin) = glb_document(&preview.glb);
        let texture = doc["meshes"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|mesh| mesh["primitives"].as_array().unwrap())
            .find(|primitive| {
                let material = &doc["materials"][primitive["material"].as_u64().unwrap() as usize];
                material["pbrMetallicRoughness"]
                    .get("baseColorTexture")
                    .is_some()
            })
            .unwrap();
        let attrs = &texture["attributes"];
        assert!(attrs.get("_PERO_Q").is_none(), "{version}");
        assert!(attrs.get("_PERO_FACE").is_none(), "{version}");
        let origin = (0..6)
            .find(|&index| vertex(&doc, bin, &attrs["POSITION"], index) == [0.; 3])
            .unwrap();
        assert_eq!(
            float_attribute(&doc, bin, &attrs["TEXCOORD_0"], origin),
            [0.; 2]
        );
    }
}

#[test]
fn groups_projective_faces_and_keeps_affine_triangles_untagged_in_the_same_primitive() {
    let mut model = Model::parse(&fixture("2026", "pin-one.skp")).unwrap();
    let mesh = &mut model
        .geometry
        .iter_mut()
        .find(|run| run.def_index.is_none())
        .unwrap()
        .mesh;
    let mut second_projective = mesh.faces[0].clone();
    let mut affine_face = mesh.faces[0].clone();
    let vertex_at = |x: f64, y: f64| {
        mesh.vertices
            .iter()
            .position(|point| (point[0] - x).abs() < 1e-8 && (point[1] - y).abs() < 1e-8)
            .unwrap() as u32
    };
    let bottom = vertex_at(1., 0.);
    let top = vertex_at(1., 1.);
    let outside = mesh.vertices.len() as u32;
    let outside_top = outside + 1;
    mesh.vertices.extend([[2., 0., 0.], [2., 1., 0.]]);
    for (pid, v0, v1) in [
        (50_001, bottom, outside),
        (50_002, outside, top),
        (50_004, top, outside_top),
        (50_005, outside_top, outside),
    ] {
        mesh.edges.push(MeshEdge {
            pid,
            v0,
            v1,
            ..Default::default()
        });
    }
    affine_face.pid = 50_003;
    affine_face.outer = vec![top, outside, bottom];
    affine_face.texture = None;
    second_projective.pid = 50_006;
    second_projective.outer = vec![top, outside_top, outside];
    mesh.faces.extend([affine_face, second_projective]);
    let bytes = Document::from_model(&model).unwrap().write().unwrap();
    let preview = convert(&bytes, "Грани с общим материалом").unwrap();
    let (doc, bin) = glb_document(&preview.glb);
    let attrs = doc["meshes"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|mesh| mesh["primitives"].as_array().unwrap())
        .map(|primitive| &primitive["attributes"])
        .find(|attribute| attribute.get("_PERO_Q").is_some())
        .unwrap();
    let q_entry = &doc["accessors"][attrs["_PERO_Q"].as_u64().unwrap() as usize];
    assert_eq!(q_entry["count"], 12);
    let q_at = |index| float_attribute::<1>(&doc, bin, &attrs["_PERO_Q"], index)[0];
    assert!((0..6).any(|index| (q_at(index) - 1.).abs() > 0.1));
    for index in 6..9 {
        assert_eq!(q_at(index), 1.);
    }
    let face_at = |index| float_attribute::<1>(&doc, bin, &attrs["_PERO_FACE"], index)[0];
    assert!(face_at(0) > 0. && (1..6).all(|index| face_at(index) == face_at(0)));
    assert!((6..9).all(|index| face_at(index) == 0.));
    assert!(face_at(9) > 0. && face_at(9) != face_at(0));
    assert!((10..12).all(|index| face_at(index) == face_at(9)));
}
