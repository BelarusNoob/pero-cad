use crate::{Result, geometry::y_up, source::Visibility};
use glam::DVec3;
use serde::Serialize;
use skpwright::{GeometryRun, Model};
use std::collections::HashSet;

const MAX_AUXILIARY_OBJECTS: usize = 3_000;
const INFINITE_GUIDE: [f64; 2] = [-1e30, 1e30];

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub(super) enum AuxiliaryObject {
    Point {
        id: String,
        position_mm: [f64; 3],
    },
    Guide {
        id: String,
        position_mm: [f64; 3],
        direction: [f64; 3],
    },
}

impl AuxiliaryObject {
    fn position_mm(&self) -> [f64; 3] {
        match self {
            Self::Point { position_mm, .. } | Self::Guide { position_mm, .. } => *position_mm,
        }
    }
}

fn visible_position(
    visibility: &Visibility,
    point_m: [f64; 3],
    pid: u32,
    layer: u16,
    hidden: bool,
) -> Option<[f64; 3]> {
    if pid == 0 || !visibility.visible(hidden, pid, layer).unwrap_or(false) {
        return None;
    }
    let position = y_up(DVec3::from_array(point_m)) * 1000.;
    (position.is_finite() && position.abs().max_element() <= 1_000_000.)
        .then_some(position.to_array())
}

pub(super) fn collect(
    model: &Model,
    root: Option<&GeometryRun>,
    visibility: &Visibility,
) -> Result<Vec<AuxiliaryObject>> {
    let Some(root) = root else {
        return Ok(Vec::new());
    };
    if model
        .rendering
        .as_ref()
        .is_some_and(|view| view.guides_hidden)
    {
        return Ok(Vec::new());
    }

    let mut point_ids = HashSet::new();
    let points = root.guide_points.iter().filter_map(|point| {
        let position_mm = visible_position(
            visibility,
            point.point_m,
            point.pid,
            point.layer,
            point.hidden,
        )?;
        point_ids.insert(point.pid).then(|| AuxiliaryObject::Point {
            id: format!("skp-point-{}", point.pid),
            position_mm,
        })
    });
    let mut guide_ids = HashSet::new();
    let guides = model.guides.iter().filter_map(|guide| {
        if guide.def_index.is_some() || guide.bounds != INFINITE_GUIDE {
            return None;
        }
        let position_mm = visible_position(
            visibility,
            guide.point_m,
            guide.pid,
            guide.layer,
            guide.hidden,
        )?;
        let direction = y_up(DVec3::from_array(guide.direction))
            .try_normalize()?
            .to_array();
        guide_ids.insert(guide.pid).then(|| AuxiliaryObject::Guide {
            id: format!("skp-guide-{}", guide.pid),
            position_mm,
            direction,
        })
    });

    let objects: Vec<_> = points
        .chain(guides)
        .take(MAX_AUXILIARY_OBJECTS + 1)
        .collect();
    if objects.len() > MAX_AUXILIARY_OBJECTS {
        return Err("В обзоре поддерживается до 3000 вспомогательных объектов SKP.");
    }
    Ok(objects)
}

pub(super) fn bounds_mm(objects: &[AuxiliaryObject]) -> Option<([f64; 3], [f64; 3])> {
    let (first, rest) = objects.split_first()?;
    let mut min = first.position_mm();
    let mut max = min;
    for object in rest {
        for (axis, coordinate) in object.position_mm().into_iter().enumerate() {
            min[axis] = min[axis].min(coordinate);
            max[axis] = max[axis].max(coordinate);
        }
    }
    Some((min, max))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use skpwright::{Guide, GuidePoint, RenderingOptions, Scene};

    #[test]
    fn projects_only_visible_confirmed_root_objects() {
        let point = GuidePoint {
            pid: 1,
            point_m: [2., 3., 4.],
            ..Default::default()
        };
        let guide = Guide {
            pid: 7,
            point_m: [-1., 2., 0.5],
            direction: [0., 2., 0.],
            bounds: INFINITE_GUIDE,
            def_index: None,
            layer: 0,
            hidden: false,
            material: None,
            casts_shadows: true,
            receives_shadows: true,
            stipple: 0xffff,
        };
        let mut model = Model {
            geometry: vec![
                GeometryRun {
                    def_index: Some(1),
                    guide_points: vec![GuidePoint {
                        pid: 11,
                        ..point.clone()
                    }],
                    ..Default::default()
                },
                GeometryRun {
                    guide_points: vec![
                        point.clone(),
                        point.clone(),
                        GuidePoint {
                            pid: 2,
                            hidden: true,
                            ..point.clone()
                        },
                        GuidePoint {
                            pid: 3,
                            layer: 99,
                            ..point.clone()
                        },
                        GuidePoint {
                            pid: 4,
                            point_m: [f64::NAN, 0., 0.],
                            ..point.clone()
                        },
                        GuidePoint {
                            pid: 5,
                            point_m: [1001., 0., 0.],
                            ..point.clone()
                        },
                        GuidePoint { pid: 6, ..point },
                    ],
                    ..Default::default()
                },
            ],
            guides: vec![
                guide.clone(),
                Guide {
                    pid: 8,
                    bounds: [-1e30, 2.],
                    ..guide.clone()
                },
                Guide {
                    pid: 9,
                    direction: [0.; 3],
                    ..guide.clone()
                },
                Guide {
                    pid: 10,
                    def_index: Some(1),
                    ..guide.clone()
                },
                Guide { pid: 0, ..guide },
            ],
            scenes: vec![Scene {
                hidden_entities: vec![6],
                ..Default::default()
            }],
            selected_scene: Some(0),
            ..Default::default()
        };
        let view = Visibility::from_model(&model).unwrap();
        let objects = collect(&model, Some(&model.geometry[1]), &view).unwrap();
        assert_eq!(
            json!(objects),
            json!([
                { "id": "skp-point-1", "kind": "point", "positionMm": [2000., 4000., -3000.] },
                { "id": "skp-guide-7", "kind": "guide", "positionMm": [-1000., 500., -2000.], "direction": [0., 0., -1.] },
            ])
        );
        assert_eq!(
            bounds_mm(&objects),
            Some(([-1000., 500., -3000.], [2000., 4000., -2000.]))
        );

        model.rendering = Some(RenderingOptions {
            guides_hidden: true,
            ..Default::default()
        });
        assert!(
            collect(&model, Some(&model.geometry[1]), &view)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rejects_visible_auxiliary_objects_over_the_limit() {
        let model = Model::default();
        let view = Visibility::from_model(&model).unwrap();
        let mut root = GeometryRun {
            guide_points: (1..=3000)
                .map(|pid| GuidePoint {
                    pid,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        assert_eq!(collect(&model, Some(&root), &view).unwrap().len(), 3000);
        root.guide_points.push(GuidePoint {
            pid: 3001,
            ..Default::default()
        });
        assert_eq!(
            collect(&model, Some(&root), &view).err(),
            Some("В обзоре поддерживается до 3000 вспомогательных объектов SKP.")
        );
    }
}
