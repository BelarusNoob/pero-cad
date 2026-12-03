use skpwright::{Diagnostic, GeometryRun, Model};
use skpwright_upstream::{
    Definition, GeometryRun as UpstreamRun, Mesh, MeshEdge, MeshFace, Model as UpstreamModel,
    PlacedInstance, Release, SectionPlane, StreamDocument, WriteEnv,
};

const COMPONENT: &str = "Контрольное определение";
const OTHER_COMPONENT: &str = "Соседнее определение";
const DEFINITION: usize = 37;
const OTHER_DEFINITION: usize = 31;
const PLANE: [f64; 4] = [0., 0., -1., 20.];

fn original_stream(active: Option<usize>) -> Vec<u8> {
    let mesh = || Mesh {
        vertices: vec![[0., 0., 0.], [1., 0., 1.], [0., 0., 1.]],
        faces: vec![MeshFace {
            outer: vec![0, 1, 2],
            normal: [0., -1., 0.],
            ..Default::default()
        }],
        edges: [(0, 1), (1, 2), (2, 0)]
            .into_iter()
            .map(|(v0, v1)| MeshEdge {
                v0,
                v1,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    let section = 901;
    let other_section = 801;
    let source = UpstreamModel {
        definitions: [(OTHER_DEFINITION, OTHER_COMPONENT), (DEFINITION, COMPONENT)]
            .into_iter()
            .map(|(slot, name)| Definition {
                name: name.into(),
                map_index: Some(slot),
                ..Default::default()
            })
            .collect(),
        definition_links: vec![(OTHER_DEFINITION as u32, 0), (DEFINITION as u32, 1)],
        geometry: vec![
            UpstreamRun {
                def_index: Some(OTHER_DEFINITION),
                mesh: mesh(),
                sections: vec![SectionPlane {
                    pid: other_section,
                    plane: [0., 1., 0., 30.],
                    ..Default::default()
                }],
                active_section: (active == Some(OTHER_DEFINITION)).then_some(other_section),
                ..Default::default()
            },
            UpstreamRun {
                def_index: Some(DEFINITION),
                mesh: mesh(),
                sections: vec![
                    SectionPlane {
                        pid: 900,
                        plane: [1., 0., 0., 10.],
                        ..Default::default()
                    },
                    SectionPlane {
                        pid: section,
                        plane: PLANE,
                        ..Default::default()
                    },
                ],
                active_section: (active == Some(DEFINITION)).then_some(section),
                ..Default::default()
            },
            UpstreamRun {
                placed: [
                    (OTHER_DEFINITION, 160.),
                    (DEFINITION, 0.),
                    (DEFINITION, 80.),
                ]
                .into_iter()
                .map(|(definition, x)| PlacedInstance {
                    defref: definition as u32,
                    transform: [1., 0., 0., 0., 1., 0., 0., 0., 1., x, 0., 0., 1.],
                    ..Default::default()
                })
                .collect(),
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    StreamDocument::from_model_with(
        &source,
        Release::R2017,
        WriteEnv {
            unix_time: 42,
            seed: 1,
        },
    )
    .unwrap()
    .write()
}

fn read_definition(model: &Model) -> &GeometryRun {
    assert!(matches!(
        model.diagnostics.first(),
        Some(Diagnostic::WholeFile)
    ));
    assert!(!model.diagnostics.iter().any(Diagnostic::is_desync));
    let root = model
        .geometry
        .iter()
        .find(|r| r.def_index.is_none())
        .unwrap();
    assert!(root.active_section.is_none());
    let definition = model
        .definitions
        .iter()
        .find(|d| d.name == COMPONENT)
        .unwrap();
    let slot = definition.map_index.unwrap();
    assert_eq!(root.placed.len(), 3);
    assert_eq!(
        root.placed
            .iter()
            .filter(|p| p.defref as usize == slot)
            .count(),
        2
    );
    model
        .geometry
        .iter()
        .find(|r| r.def_index == Some(slot))
        .unwrap()
}

#[test]
fn reads_the_active_plane_of_the_exact_stream_definition() {
    let decoded = Model::parse(&original_stream(Some(DEFINITION))).unwrap();
    let run = read_definition(&decoded);
    assert_eq!(run.sections.len(), 2);
    let section = run.sections.iter().find(|s| s.plane == PLANE).unwrap();
    assert!(section.pid != 0);
    assert_eq!(run.active_section, Some(section.pid));
}

#[test]
fn keeps_planes_in_an_inactive_stream_definition_inactive() {
    let decoded = Model::parse(&original_stream(None)).unwrap();
    let run = read_definition(&decoded);
    assert_eq!(run.sections.len(), 2);
    assert!(run.active_section.is_none());
}

#[test]
fn rejects_an_active_plane_reference_to_a_different_definition() {
    // У синтетического файла переключается только двухбайтовая ссылка на сечение.
    // Писатель сам даёт обе ссылки, позиции не ищутся по шаблонам входных байтов.
    let inactive = original_stream(None);
    let other_active = original_stream(Some(OTHER_DEFINITION));
    let mut selected_active = original_stream(Some(DEFINITION));
    let activated_byte = |bytes: &[u8]| {
        assert_eq!(inactive.len(), bytes.len());
        let changed: Vec<_> = inactive
            .iter()
            .zip(bytes)
            .enumerate()
            .filter_map(|(index, (a, b))| (a != b).then_some(index))
            .collect();
        let [offset] = changed.as_slice() else {
            panic!("Писатель изменил несколько полей: {changed:?}")
        };
        assert_eq!(&inactive[*offset..*offset + 2], &[0, 0]);
        assert_eq!(bytes[*offset + 1], 0);
        *offset
    };
    let other_slot = activated_byte(&other_active);
    let selected_slot = activated_byte(&selected_active);
    assert!(other_slot < selected_slot);
    assert_ne!(other_active[other_slot], selected_active[selected_slot]);
    selected_active[selected_slot] = other_active[other_slot];
    let decoded = Model::parse(&selected_active).unwrap();
    assert!(matches!(
        decoded.diagnostics.first(),
        Some(Diagnostic::WholeFile)
    ));
    assert!(decoded.diagnostics.iter().any(Diagnostic::is_desync));
    assert!(
        decoded
            .geometry
            .iter()
            .all(|run| run.active_section.is_none())
    );
}
