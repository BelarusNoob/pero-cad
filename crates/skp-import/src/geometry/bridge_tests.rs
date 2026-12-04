use super::*;

fn square_with_bridge() -> (Mesh, MeshFace) {
    let mesh = Mesh {
        vertices: vec![
            [0., 0., 0.],
            [1., 0., 0.],
            [1., 1., 0.],
            [0., 1., 0.],
            [0.2, 0.2, 0.],
            [0.2, 0.4, 0.],
            [0.4, 0.4, 0.],
            [0.4, 0.2, 0.],
            [0.6, 0.6, 0.],
            [0.6, 0.8, 0.],
            [0.8, 0.8, 0.],
            [0.8, 0.6, 0.],
        ],
        ..Default::default()
    };
    let face = MeshFace {
        pid: 701,
        outer: vec![0, 4, 5, 6, 7, 4, 0, 1, 2, 3],
        ..Default::default()
    };
    (mesh, face)
}

fn sampled_position_ids(mesh: &Mesh, input: &MeshFace, shape: &FaceMesh) {
    let original_ids = input
        .outer
        .iter()
        .chain(input.holes.iter().flatten())
        .copied()
        .collect::<BTreeSet<_>>();
    let used_ids = shape
        .triangles
        .iter()
        .flat_map(|triangle| triangle.map(|index| shape.vertex_ids[index]))
        .collect::<BTreeSet<_>>();
    assert_eq!(used_ids, original_ids);
    assert_eq!(shape.vertex_ids.len(), original_ids.len());
    assert_eq!(
        shape
            .local
            .iter()
            .map(|point| point.to_array())
            .collect::<Vec<_>>(),
        shape
            .vertex_ids
            .iter()
            .map(|&id| mesh.vertices[id as usize])
            .collect::<Vec<_>>()
    );
}

#[test]
fn triangulates_single_reverse_bridge_for_both_windings_and_every_start() {
    let (mesh, mut face) = square_with_bridge();
    let tilt = 0.005;
    let applied = (40., 48.);
    face.texture = Some(Box::new(skpwright::FaceTexture {
        front: [1., 0., tilt, 0., 1., 0., 0., 0., 1.],
        back: [1., 0., 0., 0., 1., 0., 0., 0., 1.],
        front_extra: [0.; 3],
        back_extra: [0.; 3],
        front_pins: Vec::new(),
        back_pins: Vec::new(),
        flags: [0, 1],
    }));
    let placement = PlacementTransform::new(DMat4::IDENTITY).unwrap();
    let uv = FaceUv::new(&face, Side::Front, Some(applied), false).unwrap();
    let input = face.outer.clone();
    for reverse in [false, true] {
        for start in 0..input.len() {
            face.outer.clone_from(&input);
            if reverse {
                face.outer.reverse();
            }
            face.outer.rotate_left(start);
            let shape = triangulate(&mesh, &face, &mut 2_000).unwrap();
            sampled_position_ids(&mesh, &face, &shape);
            assert_eq!(shape.triangle_count(), 8);
            let mut emitted = Vec::new();
            let area = shape
                .append_vertices(&mut emitted, &placement, false, &uv, None)
                .unwrap();
            assert!((area - 0.96).abs() <= 1e-12);
            for (&vertex_index, vertex) in shape.triangles.iter().flatten().zip(&emitted) {
                let [x, y, z] = mesh.vertices[shape.vertex_ids[vertex_index] as usize];
                assert_eq!(vertex.position, [x as f32, z as f32, -y as f32]);
                let q = 1. - tilt * x / M_PER_INCH;
                let expected_u = (x / M_PER_INCH / applied.0 / q) as f32;
                let expected_v = 1. - (y / M_PER_INCH / applied.1 / q) as f32;
                assert!((vertex.uv[0] - expected_u).abs() <= 1e-6);
                assert!((vertex.uv[1] - expected_v).abs() <= 1e-6);
                assert!((vertex.texture_q - q as f32).abs() <= 1e-6);
            }
        }
    }
}

#[test]
fn triangulates_both_theater_bridge_faces_from_both_containers() {
    for version in ["2017", "2026"] {
        let native = crate::source::decode(&test_support::fixture(
            "third-party",
            &format!("theater-{version}.skp"),
        ))
        .unwrap();
        for pid in [48418, 48974] {
            let (mesh, original) = native
                .geometry
                .iter()
                .find_map(|run| {
                    run.mesh
                        .faces
                        .iter()
                        .find(|face| face.pid == pid)
                        .map(|face| (&run.mesh, face))
                })
                .unwrap();
            let mut face = MeshFace {
                pid: 701,
                ..original.clone()
            };
            for reverse in [false, true] {
                for start in [0, 20, 33] {
                    face.outer.clone_from(&original.outer);
                    if reverse {
                        face.outer.reverse();
                    }
                    face.outer.rotate_left(start);
                    let shape = triangulate(mesh, &face, &mut 10_000).unwrap();
                    sampled_position_ids(mesh, &face, &shape);
                    assert_eq!(shape.triangle_count(), 48);
                    let placement = PlacementTransform::new(DMat4::IDENTITY).unwrap();
                    let area = shape
                        .append_vertices(
                            &mut Vec::new(),
                            &placement,
                            false,
                            &FaceUv::default(),
                            None,
                        )
                        .unwrap();
                    assert!((area - 0.0005425985301912676).abs() <= 1e-10);
                }
            }
        }
    }
}

#[test]
fn retains_an_explicit_disjoint_hole_when_splitting_a_bridge() {
    let (mesh, mut face) = square_with_bridge();
    face.holes = vec![vec![8, 9, 10, 11]];
    let shape = triangulate(&mesh, &face, &mut 2_000).unwrap();
    sampled_position_ids(&mesh, &face, &shape);
    let placement = PlacementTransform::new(DMat4::IDENTITY).unwrap();
    let area = shape
        .append_vertices(&mut Vec::new(), &placement, false, &FaceUv::default(), None)
        .unwrap();
    assert!((area - 0.92).abs() <= 1e-12);
    assert_eq!(shape.triangle_count(), 14);
}

#[test]
fn checks_explicit_and_extracted_holes_for_nesting_and_intersection() {
    let (mut mesh, mut face) = square_with_bridge();
    face.holes = vec![vec![8, 9, 10, 11]];
    for (hole, expected_error) in [
        (
            [
                [0.24, 0.24, 0.],
                [0.24, 0.3, 0.],
                [0.3, 0.3, 0.],
                [0.3, 0.24, 0.],
            ],
            "Вложенные вырезы грани SKP не поддерживаются.",
        ),
        (
            [
                [0.3, 0.3, 0.],
                [0.3, 0.5, 0.],
                [0.5, 0.5, 0.],
                [0.5, 0.3, 0.],
            ],
            "Контуры грани SKP пересекаются.",
        ),
    ] {
        mesh.vertices[8..].copy_from_slice(&hole);
        assert_eq!(
            triangulate(&mesh, &face, &mut 2_000).err(),
            Some(expected_error)
        );
    }
}

#[test]
fn evaluates_the_2d_budget_once_after_removing_the_bridge() {
    let (mesh, bridged) = square_with_bridge();
    let explicit = MeshFace {
        outer: vec![0, 1, 2, 3],
        holes: vec![vec![4, 5, 6, 7]],
        ..bridged.clone()
    };
    let mut explicit_budget = 2_000;
    let mut bridged_budget = 2_000;
    triangulate(&mesh, &explicit, &mut explicit_budget).unwrap();
    triangulate(&mesh, &bridged, &mut bridged_budget).unwrap();
    assert_eq!(bridged_budget, explicit_budget);
}

#[test]
fn rejects_real_crossings_two_bridges_and_coordinate_matches_with_different_ids() {
    let (mut mesh, mut face) = square_with_bridge();
    for ring in [
        vec![0, 2, 1, 3],
        vec![0, 4, 5, 6, 7, 4, 0, 1, 2, 8, 9, 10, 11, 8, 2, 3],
    ] {
        face.outer = ring;
        assert_eq!(
            triangulate(&mesh, &face, &mut 2_000).err(),
            Some("Контуры грани SKP пересекаются.")
        );
    }

    // После снятия одного точного шва остаётся настоящий перекрёст в петле выреза.
    mesh.vertices[7] = [0.38, 0.18, 0.];
    face.outer = vec![0, 4, 6, 7, 5, 4, 0, 1, 2, 3];
    assert_eq!(
        triangulate(&mesh, &face, &mut 2_000).err(),
        Some("Контуры грани SKP пересекаются.")
    );

    mesh.vertices[7] = [0.4, 0.2, 0.];
    mesh.vertices.extend([mesh.vertices[4], mesh.vertices[0]]);
    face.outer = vec![0, 4, 5, 6, 7, 12, 13, 1, 2, 3];
    assert_eq!(
        triangulate(&mesh, &face, &mut 2_000).err(),
        Some("Контуры грани SKP пересекаются.")
    );
}

#[test]
fn checks_containment_after_removing_the_bridge() {
    let (mut mesh, face) = square_with_bridge();
    for pos in &mut mesh.vertices[4..8] {
        pos[0] += 1.;
        pos[1] += 1.;
    }
    assert_eq!(
        triangulate(&mesh, &face, &mut 2_000).err(),
        Some("Вырез грани SKP выходит за внешний контур.")
    );
}
