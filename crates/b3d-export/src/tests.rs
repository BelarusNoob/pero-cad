use std::collections::{BTreeSet, HashMap};

use serde_json::json;

use crate::b3d::{self, File, Node};
use crate::contour::{self, Seg};
use crate::native;
use crate::scene::Scene;

fn export(json: &str) -> File {
    let scene: Scene = serde_json::from_str(json).unwrap();
    b3d::parse(&super::verified_bytes(&native::build(&scene).unwrap()).unwrap()).unwrap()
}

fn model(file: &File) -> &Node {
    file.section("Document").unwrap().get("Model").unwrap()
}

fn parts<'a>(list: &'a Node, below: &mut Vec<&'a Node>) {
    for object in &list.children {
        below.push(object);
        if let Some(children) = object.get("Objs") {
            parts(children, below);
        }
    }
}

fn objects(file: &File) -> Vec<&Node> {
    let mut all = Vec::new();
    parts(model(file), &mut all);
    all
}

fn linear_group() -> serde_json::Value {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    scene["explicitGroupFrames"] = json!(true);
    scene["panels"][0]["groupId"] = json!("moving");
    scene["groups"] = json!([{
        "id": "moving", "name": "Выдвижная группа", "moduleId": "panel-module",
        "translation": [10, 5, -12],
        "linearMotion": {"origin":[100, 50, 0], "delta":[0, 0, -350]}
    }]);
    scene
}

#[test]
fn linear_motion_in_native_group_coordinates() {
    let scene = linear_group();
    let file = export(&scene.to_string());
    let objects = objects(&file);
    assert_eq!(objects.len(), 3);
    assert_eq!(objects[0].int("Type"), Some(1005));
    assert!(objects[0].get("Anim").is_none());
    assert_eq!(objects[1].int("Type"), Some(1005));
    assert_eq!(objects[1].f64("JointLength"), Some(0.0));
    let motion = objects[1].get("Anim").unwrap();
    assert_eq!(motion.int("AnimType"), Some(2));
    let a = motion.get("AxisStart").unwrap();
    let b = motion.get("AxisEnd").unwrap();
    assert_eq!(a.f64("x"), Some(90.0));
    assert_eq!(a.f64("y"), Some(45.0));
    assert_eq!(a.f64("z"), Some(12.0));
    assert_eq!(b.f64("z"), Some(-338.0));
    assert_eq!(objects[2].int("Type"), Some(4002));
    assert!(objects[2].get("Anim").is_none());
}

#[test]
fn invalid_linear_motion_is_not_dropped() {
    for delta in [json!([0, 0, 0]), json!([0, 0, -1_000_001])] {
        let mut scene = linear_group();
        scene["groups"][0]["linearMotion"]["delta"] = delta;
        let parsed: Scene = serde_json::from_value(scene).unwrap();
        assert!(native::build(&parsed).is_err());
    }
    let mut empty = linear_group();
    empty["panels"][0]["groupId"] = serde_json::Value::Null;
    let parsed: Scene = serde_json::from_value(empty).unwrap();
    assert!(native::build(&parsed).is_err());
}

fn rotating_group() -> serde_json::Value {
    let mut scene = linear_group();
    let group = &mut scene["groups"][0];
    group.as_object_mut().unwrap().remove("linearMotion");
    group["rotationMotion"] = json!({
        "origin": [100, 50, 0],
        "axis": [10, -20, 50],
        "angleDegrees": -97.5
    });
    scene
}

#[test]
fn rotation_motion_uses_the_world_offset_of_all_ancestors() {
    let mut scene = rotating_group();
    scene["groups"][0]["parentId"] = json!("carcass");
    scene["groups"].as_array_mut().unwrap().push(json!({
        "id":"carcass", "name":"Корпус", "moduleId":"panel-module",
        "translation":[-80, 14, 8]
    }));
    let file = export(&scene.to_string());
    let parts = objects(&file);
    assert_eq!(parts.len(), 4);
    assert!(parts[..3].iter().all(|n| n.int("Type") == Some(1005)));
    assert!(parts[0].get("Anim").is_none());
    assert!(parts[1].get("Anim").is_none());
    assert!(parts[3].get("Anim").is_none());
    let motion = parts[2].get("Anim").unwrap();
    assert_eq!(motion.int("AnimType"), Some(1));
    assert_eq!(motion.f64("Limit"), Some(-97.5));
    assert!(motion.get("Shift").is_none());
    let point = |name| {
        let p = motion.get(name).unwrap();
        ["x", "y", "z"].map(|coord| p.f64(coord).unwrap())
    };
    assert_eq!(point("AxisStart"), [170.0, 31.0, 4.0]);
    assert_eq!(point("AxisEnd"), [180.0, 11.0, 54.0]);
}

#[test]
fn rotation_and_linear_motion_are_independent_across_groups() {
    for angle in [0.1, -0.1, 90.0, 360.0, -360.0] {
        let mut scene = rotating_group();
        scene["groups"][0]["rotationMotion"]["angleDegrees"] = json!(angle);
        let mut other = linear_group();
        other["groups"][0]["id"] = json!("drawer");
        other["panels"][0]["id"] = json!("second");
        other["panels"][0]["groupId"] = json!("drawer");
        for key in ["groups", "panels"] {
            scene[key]
                .as_array_mut()
                .unwrap()
                .push(other[key][0].take());
        }
        let file = export(&scene.to_string());
        let motions: Vec<_> = objects(&file)
            .iter()
            .filter_map(|n| n.get("Anim"))
            .collect();
        assert_eq!(motions.len(), 2);
        let rotation = motions
            .iter()
            .find(|m| m.int("AnimType") == Some(1))
            .unwrap();
        let linear = motions
            .iter()
            .find(|m| m.int("AnimType") == Some(2))
            .unwrap();
        assert_eq!(rotation.f64("Limit"), Some(angle));
        assert!(linear.get("Limit").is_none());
        assert_eq!(linear.get("AxisEnd").unwrap().f64("z"), Some(-338.0));
    }
}

#[test]
fn rotation_must_be_an_object_if_supplied() {
    for rotation in [
        json!(null),
        json!([[0, 0, 0], [1, 0, 0], 95]),
        json!({"origin":[0,0,0],"axis":[0,1,0]}),
        json!({"origin":[0,0,0],"axis":[0,1,0],"angleDegrees":95,"shift":4}),
    ] {
        let mut scene = rotating_group();
        scene["groups"][0]["rotationMotion"] = rotation;
        assert!(serde_json::from_value::<Scene>(scene).is_err());
    }
}

#[test]
fn invalid_rotation_is_never_silently_removed() {
    for (field, value) in [
        ("axis", json!([0, 0, 0])),
        ("axis", json!([0, 0, 1e-9])),
        // Мировая конечная точка выходит за пределы, хотя локальная допустима.
        ("axis", json!([999_905, 0, 0])),
        ("axis", json!([999_999, 0, 0])),
        ("origin", json!([1_000_001, 50, 0])),
        ("angleDegrees", json!(0)),
        ("angleDegrees", json!(0.099)),
        ("angleDegrees", json!(-0.099)),
        ("angleDegrees", json!(360.001)),
        ("angleDegrees", json!(-360.001)),
    ] {
        let mut scene = rotating_group();
        scene["groups"][0]["rotationMotion"][field] = value;
        let parsed: Scene = serde_json::from_value(scene).unwrap();
        assert!(
            native::build(&parsed).is_err(),
            "{field}: {:?}",
            parsed.groups[0].rotation_motion
        );
    }
    let mut mixed = rotating_group();
    mixed["groups"][0]["linearMotion"] = json!({"origin":[0,0,0],"delta":[0,0,-1]});
    let parsed: Scene = serde_json::from_value(mixed).unwrap();
    assert!(native::build(&parsed).is_err());
    let mut empty = rotating_group();
    empty["panels"][0]["groupId"] = serde_json::Value::Null;
    let parsed: Scene = serde_json::from_value(empty).unwrap();
    assert!(native::build(&parsed).is_err());
}

#[test]
fn rotation_accepts_exact_minimum_axis_length_at_origin() {
    let mut scene = rotating_group();
    scene["groups"][0]["translation"] = json!([0, 0, 0]);
    scene["groups"][0]["rotationMotion"] = json!({
        "origin":[0,0,0], "axis":[0,1e-8,0], "angleDegrees":0.1
    });
    let file = export(&scene.to_string());
    let motion = objects(&file)[1].get("Anim").unwrap();
    assert_eq!(motion.get("AxisEnd").unwrap().f64("y"), Some(1e-8));
    assert_eq!(motion.f64("Limit"), Some(0.1));
}

#[test]
fn editable_panel_uses_native_10_13_fields() {
    let file = export(include_str!("../fixtures/panel.json"));
    let header = file.section("Header").unwrap();
    let doc = file.section("Document").unwrap();
    assert_eq!(header.int("Version"), Some(13));
    assert_eq!(doc.int("VersionMajor"), Some(10));
    assert_eq!(doc.int("VersionMinor"), Some(13));
    let camera = doc.get("Camera").unwrap();
    let pitch = camera.f64("AngleX").unwrap().to_radians();
    let yaw = camera.f64("AngleY").unwrap().to_radians();
    assert!(
        -yaw.cos() * pitch.cos() > 0.8,
        "inherited native view must look toward the front panels"
    );
    assert!(doc.get("Estimate").is_some());
    assert!(doc.get("AppVersion").is_none());
    assert_eq!(doc.get("ModelParams").unwrap().str("Name"), Some("Model"));

    let all = objects(&file);
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].int("Type"), Some(4001));
    assert_eq!(all[1].int("Type"), Some(4002));
    assert_eq!(all[1].f64("Thick"), Some(18.0));
    assert_eq!(all[1].str("Mat"), Some("ЛДСП Дуб"));
    let outline = contour::parse(all[1].blob("Contour").unwrap()).unwrap();
    assert_eq!(outline.len(), 4);
    assert_eq!(
        contour::bounds(&outline),
        Some(([0.0, 0.0], [200.0, 100.0]))
    );
}

#[test]
fn sketch_view_changes_only_the_initial_camera_rotation() {
    use std::f64::consts::{FRAC_PI_2, PI};

    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    let legacy = export(&scene.to_string());
    scene["explicitGroupFrames"] = json!(true);
    let baseline = export(&scene.to_string());
    let camera = baseline.section("Document").unwrap().get("Camera").unwrap();
    assert_eq!(
        legacy.section("Document").unwrap().get("Camera"),
        Some(camera)
    );
    assert_eq!(camera.f64("AngleX"), Some(18.0));
    assert_eq!(camera.f64("AngleY"), Some(152.0));

    let limit = FRAC_PI_2 - 0.01;
    for (azimuth, elevation, pitch) in [
        (0.0, 0.0, 0.0),
        (0.55, 0.29, 0.29),
        (-0.7, -0.39, -0.39),
        (2.9, 0.1, 0.1),
        (PI, FRAC_PI_2, limit),
        (-PI, -FRAC_PI_2, -limit),
        (0.3, FRAC_PI_2 - 0.005, limit),
        (-0.3, -FRAC_PI_2 + 0.005, -limit),
    ] {
        scene["sketchView"] = json!({"azimuth": azimuth, "elevation": elevation});
        let mut file = export(&scene.to_string());
        let view = file
            .sections
            .iter_mut()
            .find(|s| s.name == "Document")
            .unwrap()
            .children
            .iter_mut()
            .find(|n| n.name == "Camera")
            .unwrap();
        let check = |node: &Node, field: &str, expected: f64| {
            let actual = node.f64(field).unwrap();
            assert!(
                (actual - expected).abs() <= 1e-12,
                "{field} {actual} != {expected}"
            );
        };
        check(view, "AngleX", pitch.to_degrees());
        check(view, "AngleY", -azimuth.to_degrees());
        let rot = view.get("NavRot").unwrap();
        let (sx, cx) = (pitch / 2.0).sin_cos();
        let (sy, cy) = (azimuth / 2.0).sin_cos();
        check(rot, "x", sx * cy);
        check(rot, "y", -cx * sy);
        check(rot, "z", -sx * sy);
        check(rot, "q", cx * cy);
        for field in &mut view.children {
            if matches!(field.name.as_str(), "AngleX" | "AngleY" | "NavRot") {
                *field = camera.get(&field.name).unwrap().clone();
            }
        }
        assert_eq!(file, baseline);
    }
}

#[test]
fn sketch_view_requires_explicit_frames_and_a_strict_pair_of_angles() {
    let panel = include_str!("../fixtures/panel.json");
    let rejects = |fields: &str| {
        let input = panel.replacen('{', &format!("{{{fields},"), 1);
        if let Ok(scene) = serde_json::from_str::<Scene>(&input) {
            assert!(native::build(&scene).is_err(), "{fields}");
        }
    };
    rejects(r#""sketchView":{"azimuth":0,"elevation":0}"#);
    rejects(r#""explicitGroupFrames":false,"sketchView":{"azimuth":0,"elevation":0}"#);
    for view in [
        "null",
        "false",
        "0",
        "{}",
        "[0,0]",
        r#"{"azimuth":0}"#,
        r#"{"elevation":0}"#,
        r#"{"azimuth":0,"elevation":0,"roll":0}"#,
        r#"{"azimuth":0,"azimuth":1,"elevation":0}"#,
        r#"{"azimuth":"0","elevation":0}"#,
        r#"{"azimuth":0,"elevation":null}"#,
        r#"{"azimuth":1e999,"elevation":0}"#,
        r#"{"azimuth":3.141592653589794,"elevation":0}"#,
        r#"{"azimuth":-3.141592653589794,"elevation":0}"#,
        r#"{"azimuth":0,"elevation":1.570796326794897}"#,
        r#"{"azimuth":0,"elevation":-1.570796326794897}"#,
    ] {
        rejects(&format!(
            r#""explicitGroupFrames":true,"sketchView":{view}"#
        ));
    }
}

#[test]
fn identified_material_keeps_the_native_catalog_label_and_provenance() {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    scene["materials"][0]["name"] = json!("Фасадный материал A01");
    scene["materials"][0]["product"] = json!({
        "manufacturer": "Поставщик", "article": "A01", "decor": "Бежевый",
        "collection": "Палитра"
    });
    scene["materials"][0]["appearanceEstimate"] = json!(true);
    scene["materials"][0]["thicknessEstimate"] = json!(false);
    scene["materials"][0]["panelLayers"] = json!({
        "core": "mdf", "front": "natural-oak-veneer", "back": "natural-oak-veneer"
    });
    scene["materials"][0]["roughness"] = json!(0.87);
    let file = export(&scene.to_string());
    let objects = objects(&file);
    let panel = objects
        .iter()
        .find(|p| p.int("Type") == Some(4002))
        .unwrap();
    let user = panel.get("Params").unwrap().get("User").unwrap();
    let get = |name| {
        user.children
            .iter()
            .find(|property| property.str("Name") == Some(name))
            .and_then(|property| property.str("Value"))
    };
    assert_eq!(panel.str("Mat"), Some("Фасадный материал A01"));
    assert_eq!(get("PERO_MATERIAL_ARTICLE"), Some("A01"));
    assert_eq!(get("PERO_MATERIAL_MANUFACTURER"), Some("Поставщик"));
    assert_eq!(get("PERO_MATERIAL_DECOR"), Some("Бежевый"));
    assert_eq!(get("PERO_MATERIAL_APPEARANCE_ESTIMATED"), Some("true"));
    assert_eq!(get("PERO_MATERIAL_THICKNESS_ESTIMATED"), Some("false"));
    assert_eq!(get("PERO_MATERIAL_PANEL_CORE"), Some("mdf"));
    assert_eq!(get("PERO_MATERIAL_FRONT_FACE"), Some("natural-oak-veneer"));
    assert_eq!(get("PERO_MATERIAL_BACK_FACE"), Some("natural-oak-veneer"));
}

#[test]
fn custom_stock_metres_and_pieces_keep_native_panel_and_turned_body_geometry() {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    scene["materials"] = json!([
        {"id": "oak", "name": "Профиль с натуральным шпоном", "color": "#A88667", "kind": "component",
         "thickness": 0, "unit": "м", "stockForm": "linear-profile"},
        {"id": "turned-wood", "name": "Точёная деревянная вставка", "color": "#A88667", "kind": "component",
         "thickness": 0, "unit": "шт", "stockForm": "turned-blank"}
    ]);
    scene["panels"][0]["max"][2] = json!(80);
    scene["solids"] = json!([{
        "id": "inlay", "moduleId": "panel-module", "name": "Вставка", "materialId": "turned-wood",
        "min": [210, 0, 0], "max": [230, 20, 30],
        "frame": {"origin": [220, 10, 0], "rotation": [0, 0, 0, 1]},
        "geometry": {"kind": "turned", "profile": [
            {"type": "line", "start": [2, 0], "end": [10, 0]},
            {"type": "line", "start": [10, 0], "end": [10, 30]},
            {"type": "line", "start": [10, 30], "end": [2, 30]},
            {"type": "line", "start": [2, 30], "end": [2, 0]}
        ]}
    }]);
    let file = export(&scene.to_string());
    let shapes = objects(&file);
    let panel = shapes
        .iter()
        .find(|shape| shape.int("Type") == Some(4002))
        .unwrap();
    let turned = shapes
        .iter()
        .find(|shape| shape.int("Type") == Some(2001))
        .unwrap();
    assert_eq!(panel.f64("Thick"), Some(80.0));
    assert_eq!(panel.str("Mat"), Some("Профиль с натуральным шпоном"));
    assert_eq!(turned.str("Mat"), Some("Точёная деревянная вставка"));
    assert!(turned.blob("Trajectory").is_some());

    scene["materials"][1]["stockForm"] = json!("unknown-form");
    assert!(serde_json::from_value::<Scene>(scene).is_err());
}

#[test]
fn reflected_contour_keeps_edge_and_cut_positions() {
    let file = export(include_str!("../fixtures/rounded-panel.json"));
    let panel = objects(&file)[1];
    let outline = contour::parse(panel.blob("Contour").unwrap()).unwrap();
    assert_eq!(outline.len(), 7);
    let butt = &panel.get("Butts").unwrap().children[0];
    let edge = outline[butt.int("Elem").unwrap() as usize];
    assert_eq!(
        edge,
        Seg::Line {
            a: [300.0, 40.0],
            b: [300.0, 180.0]
        }
    );

    let cut = &panel.get("Cuts").unwrap().children[0];
    let path = contour::parse(cut.blob("Trajectory").unwrap()).unwrap();
    assert_eq!(
        path,
        vec![Seg::Circle {
            c: [250.0, 25.0],
            r: 4.0
        }]
    );
    let section = contour::parse(cut.blob("Contour").unwrap()).unwrap();
    assert_eq!(contour::bounds(&section), Some(([0.0, -0.1], [4.0, 8.0])));
}

#[test]
fn identity_frames_for_modules_and_groups_are_opt_in() {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    scene["groups"] = json!([{"id":"fixed","moduleId":"panel-module","name":"Fixed"}]);
    scene["panels"][0]["groupId"] = json!("fixed");
    for mode in [None, Some(false), Some(true)] {
        if let Some(enabled) = mode {
            scene["explicitGroupFrames"] = json!(enabled);
        }
        let file = export(&scene.to_string());
        let all = objects(&file);
        assert_eq!(all.len(), 3);
        for list in &all[..2] {
            assert_eq!(list.int("Type"), Some(4001));
            let frame = list.get("Trans");
            assert_eq!(frame.is_some(), mode == Some(true));
            if let Some(frame) = frame {
                for field in ["X", "Y", "Z", "Rx", "Ry", "Rz"] {
                    assert_eq!(frame.f64(field), Some(0.0));
                }
                assert_eq!(frame.f64("Rw"), Some(1.0));
            }
        }
    }
}

#[test]
fn reference_poses_keep_all_groups_bends_and_cuts() {
    let closed = export(include_str!("../fixtures/reference-tumba.json"));
    let open = export(include_str!("../fixtures/reference-tumba-open.json"));
    let mut cut_names_per_pose = Vec::new();
    let mut object_ids_per_pose = Vec::new();
    for file in [&closed, &open] {
        let all = objects(file);
        assert_eq!(all.len(), 106);
        let mut counts = HashMap::new();
        let mut ids = HashMap::new();
        let mut bends = 0;
        let mut cut_names = BTreeSet::new();
        for object in all {
            *counts.entry(object.int("Type").unwrap()).or_insert(0) += 1;
            ids.insert(object.str("Name").unwrap(), object.int("ID").unwrap());
            bends += usize::from(object.get("BentContour").is_some());
            if let Some(cuts) = object.get("Cuts") {
                for cut in &cuts.children {
                    assert!(cut_names.insert(cut.str("Name").unwrap()));
                }
            }
        }
        assert_eq!(
            counts,
            HashMap::from([(4001, 26), (4002, 42), (2001, 33), (2004, 5)])
        );
        assert_eq!(bends, 3);
        assert_eq!(cut_names.len(), 32);
        cut_names_per_pose.push(cut_names);
        object_ids_per_pose.push(ids);
    }
    assert_eq!(cut_names_per_pose[0], cut_names_per_pose[1]);
    assert_eq!(object_ids_per_pose[0], object_ids_per_pose[1]);
    let open_objects = objects(&open);
    for (name, travel) in [("drawer_group", -80.0), ("intermediate_group", -40.0)] {
        let group = open_objects
            .iter()
            .find(|object| object.str("Name") == Some(name))
            .unwrap();
        assert_eq!(group.get("Trans").unwrap().f64("Z"), Some(travel));
    }
}

#[test]
fn invalid_operations_report_the_affected_panel_or_group() {
    let mut scene: Scene =
        serde_json::from_str(include_str!("../fixtures/panel-machining.json")).unwrap();
    scene.panels[0].holes[0].center = [1.0, 1.0];
    let error = native::build(&scene).unwrap_err();
    assert!(error.contains("panel \"panel\""));
    assert!(error.contains("circle must fit inside"));

    let mut scene: Scene =
        serde_json::from_str(include_str!("../fixtures/reference-tumba.json")).unwrap();
    scene.groups[0].parent_id = Some(scene.groups[0].id.clone());
    let error = native::build(&scene).unwrap_err();
    assert!(error.contains("cyclic"));
}

#[test]
fn milling_keeps_a_closed_native_path_and_the_exact_section_at_the_face() {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    scene["motions"] = json!([{
        "id": "explore", "label": "Drawer", "kind": "drawer", "base": 0,
        "tracks": [{"partIds": ["panel"], "type": "slide", "offset": [0, 0, 80]}]
    }]);
    scene["motionWarnings"] = json!([]);
    scene["panels"][0]["milling"] = json!([{
        "id": "outer", "name": "Поясок", "face": "max",
        "path": [
            {"type": "line", "start": [20, 20], "end": [180, 20]},
            {"type": "line", "start": [180, 20], "end": [180, 80]},
            {"type": "line", "start": [180, 80], "end": [20, 80]},
            {"type": "line", "start": [20, 80], "end": [20, 20]}
        ],
        "profile": [[-2, 0], [0, 0], [4, 0], [2, 3], [-1, 3]]
    }]);
    scene["panels"][0]["holes"] = json!([{
        "name": "Ручка", "center": [100, 50], "diameter": 5, "depth": 18, "face": "max"
    }]);
    scene["panels"][0]["edges"] = json!([{"segmentIndex": 2, "materialId": "oak", "thickness": 1}]);

    let file = export(&scene.to_string());
    let panel = objects(&file)[1];
    let cuts = &panel.get("Cuts").unwrap().children;
    assert_eq!(cuts.len(), 2);
    assert_eq!(cuts[1].str("Name"), Some("Ручка"));
    let cut = &cuts[0];
    assert_eq!(cut.str("Name"), Some("Поясок"));
    assert_eq!(cut.str("Sign"), Some("PERO_MILLING_V1:outer"));
    let path = contour::parse(cut.blob("Trajectory").unwrap()).unwrap();
    assert_eq!(path.len(), 4);
    let position = panel.get("Trans").unwrap();
    let world = |[x, y]: [f64; 2]| {
        [
            x + position.f64("X").unwrap(),
            y + position.f64("Y").unwrap(),
        ]
    };
    assert_eq!(world([0.0, 0.0]), [100.0, 50.0]);
    let (lo, hi) = contour::bounds(&path).unwrap();
    assert_eq!((world(lo), world(hi)), ([20.0, 20.0], [180.0, 80.0]));
    assert_eq!(position.f64("Z"), Some(0.0));
    let holes = contour::parse(cuts[1].blob("Trajectory").unwrap()).unwrap();
    let Seg::Circle { c, r } = holes[0] else {
        panic!("expected a circular bore")
    };
    assert_eq!((world(c), r), ([100.0, 50.0], 2.5));
    let outline = contour::parse(panel.blob("Contour").unwrap()).unwrap();
    let (a, b) = contour::ends(
        &outline[panel.get("Butts").unwrap().children[0].int("Elem").unwrap() as usize],
    );
    assert_eq!((world(a), world(b)), ([200.0, 100.0], [0.0, 100.0]));
    let section = contour::parse(cut.blob("Contour").unwrap()).unwrap();
    assert_eq!(section.len(), 6);
    assert_eq!(contour::bounds(&section), Some(([-2.0, 15.0], [4.0, 18.1])));
    let bevel = Seg::Line {
        a: [4.0, 18.0],
        b: [2.0, 15.0],
    };
    assert!(section.contains(&bevel) || section.contains(&contour::reversed(&bevel)));
}

#[test]
fn edge_open_milling_writes_the_uncapped_workpiece_edge_and_keeps_the_depth() {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    // Left of this downward trajectory points into the board. The other side of
    // the section travels 0.25 mm beyond the outer edge through the full 8 mm depth.
    scene["panels"][0]["milling"] = json!([{
        "id":"grip", "name":"Edge grip", "face":"min", "boundary":"edge-open",
        "path":[{"type":"line", "start":[9,80], "end":[9,20]}],
        "profile":[[-9.25,0],[9,0],[3.24,8],[-9.25,8]]
    }]);
    for plane in ["xy", "xz", "yz"] {
        scene["panels"][0]["plane"] = json!(plane);
        scene["panels"][0]["max"] = match plane {
            "xy" => json!([200, 100, 18]),
            "xz" => json!([200, 18, 100]),
            _ => json!([18, 200, 100]),
        };
        let file = export(&scene.to_string());
        let parts = objects(&file);
        let leaf = parts
            .iter()
            .find(|part| part.int("Type") == Some(4002))
            .unwrap();
        let grip = &leaf.get("Cuts").unwrap().children[0];
        assert_eq!(grip.str("Sign"), Some("PERO_MILLING_V1:grip"));
        let path = contour::parse(grip.blob("Trajectory").unwrap()).unwrap();
        assert_eq!(path.len(), 1);
        assert_eq!(contour::length(&path[0]), 60.0);
        let section = contour::parse(grip.blob("Contour").unwrap()).unwrap();
        let (lo, hi) = contour::bounds(&section).unwrap();
        assert_eq!(lo[1], -0.1);
        assert_eq!(hi[1], 8.0);
        assert_eq!(hi[0] - lo[0], 18.25);
        assert_eq!(if plane == "xz" { hi[0] } else { -lo[0] }, 9.25);
    }
    scene["panels"][0]["milling"][0]["path"][0]["start"][0] = json!(30);
    scene["panels"][0]["milling"][0]["path"][0]["end"][0] = json!(30);
    let parsed: Scene = serde_json::from_value(scene).unwrap();
    assert!(
        native::build(&parsed)
            .unwrap_err()
            .contains("exactly one straight outer edge")
    );
}

#[test]
fn reflected_milling_flips_signed_offsets_and_rejects_excess_depth() {
    let mut scene: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/panel.json")).unwrap();
    let panel = &mut scene["panels"][0];
    panel["plane"] = json!("xz");
    panel["max"] = json!([200, 18, 100]);
    panel["milling"] = json!([{
        "id": "offset", "name": "Offset groove", "face": "min",
        "path": [{"type": "line", "start": [20, 40], "end": [180, 40]}],
        "profile": [[1, 0], [6, 0], [4, 2], [1, 2]]
    }]);
    panel["holes"] = json!([{"center": [100, 75], "diameter": 6, "depth": 9, "face": "min"}]);
    panel["edges"] = json!([{"segmentIndex": 1, "materialId": "oak", "thickness": 1}]);
    let file = export(&scene.to_string());
    let native = objects(&file)[1];
    let cuts = &native.get("Cuts").unwrap().children;
    let cut = &cuts[0];
    let path = contour::parse(cut.blob("Trajectory").unwrap()).unwrap();
    let position = native.get("Trans").unwrap();
    let world = |[u, v]: [f64; 2]| {
        [
            position.f64("X").unwrap() + u,
            position.f64("Y").unwrap(),
            position.f64("Z").unwrap() - v,
        ]
    };
    let near = |actual: [f64; 3], expected: [f64; 3]| {
        assert!(
            actual
                .into_iter()
                .zip(expected)
                .all(|(a, b)| (a - b).abs() < 1e-8)
        );
    };
    near(world([0.0, 0.0]), [100.0, 0.0, 50.0]);
    let (a, b) = contour::ends(&path[0]);
    near(world(a), [20.0, 0.0, 40.0]);
    near(world(b), [180.0, 0.0, 40.0]);
    let bore = contour::parse(cuts[1].blob("Trajectory").unwrap()).unwrap();
    let Seg::Circle { c, r } = bore[0] else {
        panic!("expected a circular bore")
    };
    assert_eq!(r, 3.0);
    near(world(c), [100.0, 0.0, 75.0]);
    let outline = contour::parse(native.blob("Contour").unwrap()).unwrap();
    let (a, b) = contour::ends(
        &outline[native.get("Butts").unwrap().children[0]
            .int("Elem")
            .unwrap() as usize],
    );
    let mut endpoints = [world(a), world(b)];
    endpoints.sort_by(|a, b| a[2].total_cmp(&b[2]));
    near(endpoints[0], [200.0, 0.0, 0.0]);
    near(endpoints[1], [200.0, 0.0, 100.0]);
    let section = contour::parse(cut.blob("Contour").unwrap()).unwrap();
    assert_eq!(contour::bounds(&section), Some(([-6.0, -0.1], [-1.0, 2.0])));

    scene["panels"][0]["milling"][0]["profile"][2][1] = json!(18.5);
    let rejected: Scene = serde_json::from_value(scene).unwrap();
    let error = native::build(&rejected).unwrap_err();
    assert!(error.contains("milling \"offset\""));
    assert!(error.contains("depth must stay within"));
}

#[test]
fn small_tilt_of_a_long_extrusion_contributes_to_world_bounds() {
    let angle = 3.0e-7_f64;
    let half = angle / 2.0;
    let mut scene = json!({
        "units": "mm", "name": "Test", "modules": [{"id": "m", "name": "m"}],
        "materials": [{"id": "wood", "name": "Wood", "color": "#CCAA99"}],
        "panels": [],
        "solids": [{
            "id": "rail", "moduleId": "m", "name": "Rail", "materialId": "wood",
            "min": [0, -18.0 * angle.sin(), 0],
            "max": [45, 1900.0 * angle.cos(), 1900.0 * angle.sin() + 18.0 * angle.cos()],
            "frame": {"origin": [0, 0, 0], "rotation": [half.sin(), 0, 0, half.cos()]},
            "geometry": {"kind": "extrusion", "height": 18, "contours": [[
                {"type": "line", "start": [0, 0], "end": [45, 0]},
                {"type": "line", "start": [45, 0], "end": [45, 1900]},
                {"type": "line", "start": [45, 1900], "end": [0, 1900]},
                {"type": "line", "start": [0, 1900], "end": [0, 0]}
            ]]}
        }]
    });
    let file = export(&scene.to_string());
    let pose = objects(&file)[1].get("Trans").unwrap();
    assert!((pose.f64("Rx").unwrap() - half.sin()).abs() < 1e-15);

    scene["solids"][0]["max"][2] = json!(18.0);
    let rejected: Scene = serde_json::from_value(scene).unwrap();
    let error = native::build(&rejected).unwrap_err();
    assert!(error.contains("world bounds"));
}

#[test]
fn turned_profile_keeps_arcs_and_uses_analytic_bounds_under_rotation() {
    let theta = std::f64::consts::PI / 12.0;
    let circle_radius = 5.0;
    let center_radius = 22.0;
    let width = center_radius * (2.0 * theta).cos() + circle_radius;
    let depth = center_radius * (2.0 * theta).sin() + circle_radius;
    let scene = json!({
        "units": "mm", "name": "Turned body", "modules": [{"id": "m", "name": "m"}],
        "materials": [{"id": "wood", "name": "Wood", "color": "#CCAA99"}],
        "panels": [],
        "solids": [{
            "id": "turned", "moduleId": "m", "name": "Turned ring", "materialId": "wood",
            "min": [-width, -27, -depth], "max": [width, 27, depth],
            "frame": {"origin": [0, 0, 0], "rotation": [0, theta.sin(), 0, theta.cos()]},
            "geometry": {"kind": "turned", "profile": [
                {"type": "arc", "start": [27, 0], "end": [17, 0], "center": [22, 0], "clockwise": false},
                {"type": "arc", "start": [17, 0], "end": [27, 0], "center": [22, 0], "clockwise": false}
            ]}
        }]
    });
    let file = export(&scene.to_string());
    let solid = objects(&file)[1];
    assert_eq!(solid.int("Type"), Some(2001));
    let path = contour::parse(solid.blob("Trajectory").unwrap()).unwrap();
    assert_eq!(
        path,
        vec![Seg::Circle {
            c: [0.0; 2],
            r: 27.0
        }]
    );
    let section = contour::parse(solid.blob("Contour").unwrap()).unwrap();
    assert_eq!(section.len(), 2);
    assert!(section.iter().all(|s| matches!(
        s,
        Seg::Arc {
            c: [5.0, 0.0],
            ccw: false,
            ..
        }
    )));

    let mut bad_scene = scene;
    bad_scene["solids"][0]["geometry"]["profile"] =
        json!([{"type": "circle", "center": [2, 0], "radius": 5}]);
    let rejected: Scene = serde_json::from_value(bad_scene).unwrap();
    let error = native::build(&rejected).unwrap_err();
    assert!(error.contains("nonnegative radii"));
}
