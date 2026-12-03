use pero_skp_import::convert;
use serde_json::Value as Json;
use skpwright::{
    Attributes, Definition, Dictionary, GeometryRun, Material, Mesh, MeshEdge, MeshFace, Model,
    Owner, PlacedInstance, Release, StreamDocument, Value,
};

fn attributes(owner: Owner, values: &[(&str, Value)]) -> Attributes {
    Attributes {
        owner,
        dictionaries: vec![Dictionary {
            name: "ladb_opencutlist".to_owned(),
            entries: values
                .iter()
                .map(|(key, value)| ((*key).to_owned(), value.clone()))
                .collect(),
            ..Default::default()
        }],
    }
}

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn material(name: &str, rgba: [u8; 4]) -> Material {
    Material::Solid {
        name: name.to_owned(),
        rgba,
        colorize_type: 0,
        opacity: 1.0,
    }
}

fn panel_mesh() -> Mesh {
    let (length, width, thickness) = (0.4, 0.25, 0.018);
    let vertices = vec![
        [0., 0., 0.],
        [length, 0., 0.],
        [length, width, 0.],
        [0., width, 0.],
        [0., 0., thickness],
        [length, 0., thickness],
        [length, width, thickness],
        [0., width, thickness],
    ];
    let faces = [
        ([0, 3, 2, 1], [0., 0., -1.], 1),
        ([4, 5, 6, 7], [0., 0., 1.], 1),
        ([0, 1, 5, 4], [0., -1., 0.], 2),
        ([1, 2, 6, 5], [1., 0., 0.], 2),
        ([2, 3, 7, 6], [0., 1., 0.], 1),
        ([3, 0, 4, 7], [-1., 0., 0.], 1),
    ]
    .into_iter()
    .map(|(outer, normal, material)| MeshFace {
        outer: outer.to_vec(),
        normal,
        front_material: Some(material),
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

fn production_model() -> Model {
    Model {
        definitions: vec![Definition {
            name: "Контрольная плита".to_owned(),
            map_index: Some(1),
            ..Default::default()
        }],
        definition_links: vec![(1, 0)],
        materials: vec![
            material("Плита", [220, 210, 183, 255]),
            material("Кромка", [170, 101, 88, 255]),
        ],
        material_links: vec![(1, 0), (2, 1)],
        geometry: vec![
            GeometryRun {
                def_index: Some(1),
                mesh: panel_mesh(),
                ..Default::default()
            },
            GeometryRun {
                placed: vec![PlacedInstance {
                    defref: 1,
                    material: 1,
                    transform: [1., 0., 0., 0., 1., 0., 0., 0., 1., 0., 0., 0., 1.],
                    ..Default::default()
                }],
                ..Default::default()
            },
        ],
        dictionaries: vec![
            attributes(
                Owner::Definition(0),
                &[("orientation_locked_on_axis", Value::Bool(true))],
            ),
            attributes(
                Owner::Material(0),
                &[
                    ("type", Value::Int(2)),
                    ("std_thicknesses", text("18mm")),
                    ("length_increase", text("5mm")),
                    ("width_increase", text("0mm")),
                    ("thickness_increase", text("0mm")),
                    ("grained", Value::Bool(true)),
                ],
            ),
            attributes(
                Owner::Material(1),
                &[
                    ("type", Value::Int(4)),
                    ("thickness", text("1mm")),
                    ("std_widths", text("22mm")),
                    ("width_increase", text("0mm")),
                    ("edge_decremented", Value::Bool(true)),
                ],
            ),
        ],
        ..Default::default()
    }
}

fn convert_model(source: &Model) -> (Json, Vec<u8>) {
    let bytes = StreamDocument::from_model(source, Release::R2017)
        .expect("encode synthetic SKP")
        .write();
    let result = convert(&bytes, "Контроль").expect("convert original geometry");
    (
        serde_json::from_slice(&result.scene_json).unwrap(),
        result.glb,
    )
}

fn close_vec(actual: &Json, expected: &[f64]) {
    let actual = actual.as_array().expect("expected dimension vector");
    assert_eq!(actual.len(), expected.len());
    for (a, b) in actual.iter().zip(expected) {
        assert!((a.as_f64().unwrap() - b).abs() < 0.0001, "{a} != {b}");
    }
}

fn verify_panel(scene: &Json) {
    assert_eq!(scene["previewParts"].as_array().unwrap().len(), 1);
    let part = &scene["previewParts"][0];
    let production = &part["production"];
    close_vec(&production["origin"], &[0., 0., 0.]);
    close_vec(&production["axes"][0], &[1., 0., 0.]);
    close_vec(&production["axes"][1], &[0., 0., -1.]);
    close_vec(&production["axes"][2], &[0., 1., 0.]);
    close_vec(&production["sizeMm"], &[400., 250., 18.]);
    close_vec(&production["allowanceMm"], &[5., 0., 0.]);
    assert_eq!(production["grained"], true);
    let edges = production["edges"].as_array().unwrap();
    assert_eq!(edges.len(), 2);
    for (index, edge) in edges.iter().enumerate() {
        assert_eq!(edge["segmentIndex"], index);
        assert_eq!(edge["thicknessMm"], 1.);
        assert_eq!(edge["widthMm"], 22.);
        assert_eq!(edge["decrement"], true);
        assert_ne!(edge["materialId"], part["materialId"]);
        assert!(
            scene["materials"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["id"] == edge["materialId"])
        );
    }
    assert!(scene["panels"].as_array().unwrap().is_empty());
}

fn verify_edge_length_increase(scene: &Json, expected: Option<f64>) {
    let expected = expected.map(Json::from);
    for edge in scene["previewParts"][0]["production"]["edges"]
        .as_array()
        .unwrap()
    {
        assert_eq!(edge.get("lengthIncreaseMm"), expected.as_ref());
    }
}

#[test]
fn reads_saved_native_skp17_panel() {
    let source = include_bytes!("fixtures/ocl-board-2017.skp");
    let converted = convert(source, "Контроль").expect("read native OCL panel");
    let scene = serde_json::from_slice(&converted.scene_json).unwrap();
    verify_panel(&scene);
    verify_edge_length_increase(&scene, Some(2.));
}

#[test]
fn preserves_zero_edge_length_increase_and_omits_unknown_values() {
    let mut source = production_model();
    let (legacy, _) = convert_model(&source);
    verify_panel(&legacy);
    verify_edge_length_increase(&legacy, None);

    source.dictionaries[2].dictionaries[0]
        .entries
        .push(("length_increase".to_owned(), text("0mm")));
    let (zero, zero_glb) = convert_model(&source);
    verify_panel(&zero);
    verify_edge_length_increase(&zero, Some(0.));

    source.dictionaries[2].dictionaries[0]
        .entries
        .last_mut()
        .unwrap()
        .1 = text("bad");
    let (invalid, invalid_glb) = convert_model(&source);
    verify_panel(&invalid);
    verify_edge_length_increase(&invalid, None);
    assert!(
        invalid_glb == zero_glb,
        "edge length increase changed the GLB bytes"
    );
}

#[test]
fn projects_explicit_ocl_sheet_properties_without_changing_preview_mesh_or_ids() {
    let source = production_model();
    let (production, glb) = convert_model(&source);
    verify_panel(&production);
    // Удаление словарей при пересохранении меняет архивные позиции объектов.
    // Меняем только булево значение, чтобы сравнивать те же вершины и идентификаторы.
    let mut plain = source;
    plain.dictionaries[0].dictionaries[0].entries[0].1 = Value::Bool(false);
    let (preview, preview_glb) = convert_model(&plain);
    assert!(
        preview_glb == glb,
        "production metadata changed the GLB bytes"
    );
    assert_eq!(
        preview["previewParts"][0]["id"],
        production["previewParts"][0]["id"]
    );
    assert_eq!(
        preview["previewParts"][0]["materialId"],
        production["previewParts"][0]["materialId"]
    );
    assert!(preview["previewParts"][0].get("production").is_none());
}

#[test]
fn transforms_the_board_frame_to_world_coordinates() {
    let mut source = production_model();
    source.geometry[1].placed[0].transform = [
        0.,
        -1.,
        0.,
        1.,
        0.,
        0.,
        0.,
        0.,
        1.,
        0.1 * skpwright::INCH,
        0.2 * skpwright::INCH,
        0.3 * skpwright::INCH,
        1.,
    ];
    let (scene, _) = convert_model(&source);
    let production = &scene["previewParts"][0]["production"];
    close_vec(&production["origin"], &[100., 300., -200.]);
    close_vec(&production["axes"][0], &[0., 0., -1.]);
    close_vec(&production["axes"][1], &[-1., 0., 0.]);
    close_vec(&production["axes"][2], &[0., 1., 0.]);
    close_vec(&production["sizeMm"], &[400., 250., 18.]);
    assert_eq!(production["edges"][0]["segmentIndex"], 0);
    assert_eq!(production["edges"][1]["segmentIndex"], 1);
}

#[test]
fn confirms_explicit_unbanded_sides_and_honours_the_definition_grain_setting() {
    let mut source = production_model();
    for face in &mut source.geometry[0].mesh.faces {
        face.front_material = Some(1);
    }
    source.dictionaries[0].dictionaries[0]
        .entries
        .push(("ignore_grain_direction".to_owned(), Value::Bool(true)));
    let (scene, _) = convert_model(&source);
    let proof = &scene["previewParts"][0]["production"];
    close_vec(&proof["sizeMm"], &[400., 250., 18.]);
    assert_eq!(proof["grained"], false);
    assert!(proof["edges"].as_array().unwrap().is_empty());
}

#[test]
fn leaves_ambiguous_faces_attributes_and_transforms_as_preview_only() {
    let changes: [(&str, fn(&mut Model)); 10] = [
        ("масштаб", |source| {
            source.geometry[1].placed[0].transform[0] = 1.25
        }),
        ("отражение", |source| {
            source.geometry[1].placed[0].transform[0] = -1.
        }),
        ("незамкнутая плита", |source| {
            source.geometry[0].mesh.faces.pop();
        }),
        ("незакреплённые оси", |source| {
            source.dictionaries[0].dictionaries[0].entries[0].1 = Value::Bool(false)
        }),
        ("многослойная заготовка", |source| {
            source.dictionaries[0].dictionaries[0]
                .entries
                .push(("thickness_layer_count".to_owned(), Value::Int(2)));
            source.dictionaries[1].dictionaries[0].entries[1].1 = text("9mm;18mm");
        }),
        ("неподтверждённая толщина", |source| {
            source.dictionaries[1].dictionaries[0].entries[1].1 = text("22mm")
        }),
        ("припуск без единиц", |source| {
            source.dictionaries[1].dictionaries[0].entries[2].1 = text("5")
        }),
        (
            "кромка с неизвестной шириной",
            |source| source.dictionaries[2].dictionaries[0].entries[2].1 = text(""),
        ),
        ("кромка с изнанки", |source| {
            let face = &mut source.geometry[0].mesh.faces[2];
            std::mem::swap(&mut face.front_material, &mut face.back_material);
        }),
        ("кромка на пласти", |source| {
            source.geometry[0].mesh.faces[1].front_material = Some(2)
        }),
    ];
    for (reason, edit) in changes {
        let mut source = production_model();
        edit(&mut source);
        let (scene, _) = convert_model(&source);
        assert!(
            !scene["previewParts"].as_array().unwrap().is_empty(),
            "{reason}"
        );
        assert!(
            scene["previewParts"]
                .as_array()
                .unwrap()
                .iter()
                .all(|part| part.get("production").is_none()),
            "{reason}"
        );
    }
}
