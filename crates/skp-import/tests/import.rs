use pero_skp_import::{INPUT_LIMIT, convert};
use serde_json::Value;
use skpwright::{
    Definition, DefinitionKind, Document, GeometryRun, Layer, Material, Mesh, MeshEdge, MeshFace,
    Model, PlacedInstance, Release, StreamDocument,
};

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

fn vertex(document: &Value, bin: &[u8], accessor: &Value, index: usize) -> [f32; 3] {
    let idx = accessor.as_u64().unwrap() as usize;
    let a = &document["accessors"][idx];
    let v = &document["bufferViews"][a["bufferView"].as_u64().unwrap() as usize];
    let offset = v["byteOffset"].as_u64().unwrap() as usize + index * 12;
    std::array::from_fn(|i| {
        f32::from_le_bytes(bin[offset + i * 4..offset + i * 4 + 4].try_into().unwrap())
    })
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
