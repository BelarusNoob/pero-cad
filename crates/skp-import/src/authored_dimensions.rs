use crate::{MAX_DEPTH, PART_LIMIT, source::Visibility};
use glam::{DMat4, DVec3};
use serde::Serialize;
use skpwright::{Anchor, Arc, Dimension, GeometryRun, MeshEdge, Model, RadialDimension};
use std::collections::{BTreeMap, BTreeSet, btree_map::Entry};

const MM_PER_M: f64 = 1000.;
const M_PER_INCH: f64 = 0.0254;

pub(super) struct Occurrence<'a> {
    pub run: Option<&'a GeometryRun>,
    pub path: Vec<u32>,
    pub world: DMat4,
    pub ordinal: usize,
}

impl Occurrence<'_> {
    fn definition(&self) -> Option<usize> {
        self.run.and_then(|run| run.def_index)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AuthoredDimension {
    id: String,
    source: &'static str,
    kind: &'static str,
    start: [f64; 3],
    end: [f64; 3],
    line_start: [f64; 3],
    line_end: [f64; 3],
    value_mm: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label_position: Option<[f64; 3]>,
}

type Entity = (Option<usize>, u32);
type UniqueIndex<K, V> = BTreeMap<K, Option<V>>;

fn unique<K: Ord, V>(index: &mut UniqueIndex<K, V>, key: K, value: V) {
    match index.entry(key) {
        Entry::Vacant(slot) => {
            slot.insert(Some(value));
        }
        Entry::Occupied(mut slot) => {
            slot.insert(None);
        }
    }
}

struct Lookup<'a, 'b> {
    occurrences: &'b [Occurrence<'a>],
    paths: UniqueIndex<Vec<u32>, usize>,
    vertices: UniqueIndex<Entity, [f64; 3]>,
    edges: UniqueIndex<Entity, &'a MeshEdge>,
    visible: &'b Visibility,
}

fn visible(view: &Visibility, hidden: bool, pid: u32, layer: u16) -> bool {
    view.visible(hidden, pid, layer).unwrap_or(false)
}

impl<'a, 'b> Lookup<'a, 'b> {
    fn new(
        occurrences: &'b [Occurrence<'a>],
        visible: &'b Visibility,
        linear: &[&Dimension],
        radial: &[&RadialDimension],
    ) -> Self {
        let mut wanted_vertices = BTreeSet::new();
        let mut wanted_edges: BTreeSet<_> = radial.iter().filter_map(|item| item.edge).collect();
        for item in linear {
            for anchor in [&item.start, &item.end] {
                if let Some(pid) = anchor.entity.filter(|&pid| pid != 0) {
                    match anchor.kind {
                        2 => wanted_vertices.insert(pid),
                        4 | 5 => wanted_edges.insert(pid),
                        _ => false,
                    };
                }
            }
        }
        let mut paths = BTreeMap::new();
        let mut vertices = BTreeMap::new();
        let mut edges = BTreeMap::new();
        let mut indexed = BTreeSet::new();
        for (index, occurrence) in occurrences.iter().enumerate() {
            if !occurrence.path.contains(&0) {
                unique(&mut paths, occurrence.path.clone(), index);
            }
            let Some(run) = occurrence.run else { continue };
            if !indexed.insert(run.def_index) {
                continue;
            }
            if !wanted_vertices.is_empty() {
                for (&pid, point) in run.mesh.vertex_pids.iter().zip(&run.mesh.vertices) {
                    if wanted_vertices.contains(&pid) {
                        unique(&mut vertices, (run.def_index, pid), *point);
                    }
                }
            }
            if !wanted_edges.is_empty() {
                for edge in &run.mesh.edges {
                    if wanted_edges.contains(&edge.pid) {
                        unique(&mut edges, (run.def_index, edge.pid), edge);
                    }
                }
            }
        }
        Self {
            occurrences,
            paths,
            vertices,
            edges,
            visible,
        }
    }

    fn edge(&self, run: &GeometryRun, pid: u32) -> Option<&'a MeshEdge> {
        let edge = self.edges.get(&(run.def_index, pid))?.as_ref()?;
        (pid != 0 && visible(self.visible, edge.hidden, pid, edge.layer)).then_some(*edge)
    }

    fn anchor(&self, owner: &Occurrence<'a>, anchor: &Anchor) -> Option<DVec3> {
        let target = if anchor.path.is_empty() {
            owner
        } else {
            if owner.path.len().checked_add(anchor.path.len())? > MAX_DEPTH {
                return None;
            }
            // Шаги пути относятся к текущему списку экземпляров. PID геометрии
            // ищется внутри найденного определения и не заменяет индекс определения.
            let mut path = owner.path.clone();
            self.paths.get(&path)?.as_ref()?;
            let mut target = owner;
            for &pid in &anchor.path {
                path.push(pid);
                target = self.occurrences.get(*self.paths.get(&path)?.as_ref()?)?;
            }
            target
        };
        let local = match anchor.kind {
            1 if anchor.entity.is_none() && anchor.path.is_empty() => {
                DVec3::from_array(anchor.point_m)
            }
            2 => {
                let run = target.run?;
                let point = self
                    .vertices
                    .get(&(run.def_index, anchor.entity?))?
                    .as_ref()?;
                DVec3::from_array(*point)
            }
            4 | 5 => {
                let run = target.run?;
                let edge = self.edge(run, anchor.entity?)?;
                let first = DVec3::from_array(*run.mesh.vertices.get(edge.v0 as usize)?);
                let second = DVec3::from_array(*run.mesh.vertices.get(edge.v1 as usize)?);
                let t = if anchor.kind == 4 {
                    0.5
                } else {
                    anchor.point_m[0]
                };
                if !(0. ..=1.).contains(&t) {
                    return None;
                }
                first.lerp(second, t)
            }
            _ => return None,
        };
        Some(target.world.transform_point3(local))
    }

    fn arc(&self, owner: &Occurrence<'a>, dimension: &'a RadialDimension) -> Option<&'a Arc> {
        if let Some(pid) = dimension.edge {
            let run = owner.run?;
            let edge = self.edge(run, pid)?;
            run.curves.get(edge.curve? as usize)?.arc.as_ref()
        } else {
            dimension.arc.as_ref()
        }
    }
}

fn scene_point(point: DVec3) -> Option<[f64; 3]> {
    let result = DVec3::new(point.x, point.z, -point.y) * MM_PER_M;
    (result.is_finite() && result.abs().max_element() <= 1_000_000.).then_some(result.to_array())
}

fn authored_label(text: &str) -> Option<String> {
    let mut label = String::new();
    let mut units = 0;
    for symbol in text.trim().chars() {
        units += symbol.len_utf16();
        if units > 255 {
            break;
        }
        label.push(if symbol.is_control() { ' ' } else { symbol });
    }
    let label = label.trim();
    (!label.is_empty()).then(|| label.to_owned())
}

fn measurement(
    id: String,
    kind: &'static str,
    start: DVec3,
    end: DVec3,
    line_start: DVec3,
    line_end: DVec3,
    text: &str,
    show_at_leader: bool,
) -> Option<AuthoredDimension> {
    let value_mm = end.distance(start) * MM_PER_M;
    if !value_mm.is_finite() || value_mm <= 0. || line_start == line_end {
        return None;
    }
    let line_end = scene_point(line_end)?;
    Some(AuthoredDimension {
        id,
        source: "skp",
        kind,
        start: scene_point(start)?,
        end: scene_point(end)?,
        line_start: scene_point(line_start)?,
        line_end,
        value_mm,
        label: authored_label(text),
        label_position: show_at_leader.then_some(line_end),
    })
}

fn linear_dimension(
    lookup: &Lookup<'_, '_>,
    owner: &Occurrence<'_>,
    item: &Dimension,
    slot: usize,
) -> Option<AuthoredDimension> {
    let start = lookup.anchor(owner, &item.start)?;
    let end = lookup.anchor(owner, &item.end)?;
    let x = DVec3::from_array(item.x_axis);
    let normal = DVec3::from_array(item.normal);
    let offset_direction = match item.variant {
        1 => normal.cross(x),
        2 => -x,
        _ => return None,
    };
    let shift = owner
        .world
        .transform_vector3(offset_direction.try_normalize()? * item.offset_m);
    measurement(
        format!("skp-dimension-{}-{}-{slot}", owner.ordinal, item.pid),
        "linear",
        start,
        end,
        start + shift,
        end + shift,
        &item.text_override,
        false,
    )
}

fn radial_dimension(
    lookup: &Lookup<'_, '_>,
    owner: &Occurrence<'_>,
    item: &RadialDimension,
    slot: usize,
) -> Option<AuthoredDimension> {
    let arc = lookup.arc(owner, item)?;
    if !(arc.radius_m.is_finite() && arc.radius_m > 0.)
        || !item.leader.iter().all(|value| value.is_finite())
    {
        return None;
    }
    let center = owner
        .world
        .transform_point3(DVec3::from_array(arc.center_m));
    let x = owner
        .world
        .transform_vector3(DVec3::from_array(arc.x_axis_m));
    let y = owner
        .world
        .transform_vector3(DVec3::from_array(arc.y_axis_m));
    let xr = x.length();
    let yr = y.length();
    // У диаметра есть смысл только для окружности. Масштаб, превращающий её
    // в эллипс, не даёт подтверждённого авторского радиуса в мировых осях.
    if !(xr > 0. && yr > 0. && (xr - yr).abs() <= xr * 1e-8 && x.dot(y).abs() <= xr * yr * 1e-8) {
        return None;
    }
    let (sin, cos) = item.leader[0].sin_cos();
    let radius = cos * x + sin * y;
    let start = if item.diameter {
        center - radius
    } else {
        center
    };
    let end = center + radius;
    let line_end = center + radius * (1. - item.leader[1] * M_PER_INCH / arc.radius_m);
    measurement(
        format!("skp-radial-{}-{}-{slot}", owner.ordinal, item.pid),
        if item.diameter { "diameter" } else { "radius" },
        start,
        end,
        start,
        line_end,
        &item.text_override,
        true,
    )
}

pub(super) fn project(
    model: &Model,
    view: &Visibility,
    occurrences: &[Occurrence<'_>],
) -> Vec<AuthoredDimension> {
    let linear: Vec<_> = model
        .dimensions
        .iter()
        .filter(|item| visible(view, item.hidden, item.pid, item.layer))
        .take(PART_LIMIT)
        .collect();
    let radial: Vec<_> = model
        .radial_dimensions
        .iter()
        .filter(|item| visible(view, item.hidden, item.pid, item.layer))
        .take(PART_LIMIT)
        .collect();
    if linear.is_empty() && radial.is_empty() {
        return Vec::new();
    }
    let lookup = Lookup::new(occurrences, view, &linear, &radial);
    let by_definition = |definition: Option<usize>| {
        occurrences
            .iter()
            .filter(move |owner| owner.definition() == definition)
    };
    let linear = linear.iter().enumerate().flat_map(|(slot, item)| {
        let lookup = &lookup;
        by_definition(item.def_index)
            .filter_map(move |owner| linear_dimension(lookup, owner, item, slot))
    });
    let radial = radial.iter().enumerate().flat_map(|(slot, item)| {
        let lookup = &lookup;
        by_definition(item.def_index)
            .filter_map(move |owner| radial_dimension(lookup, owner, item, slot))
    });
    linear.chain(radial).take(PART_LIMIT).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use skpwright::{Layer, Mesh};

    #[test]
    fn resolves_an_edge_parameter_relative_to_the_owning_instance() {
        let parent = GeometryRun {
            def_index: Some(40),
            ..GeometryRun::default()
        };
        let child = GeometryRun {
            def_index: Some(99),
            mesh: Mesh {
                vertices: vec![[0., 0., 0.], [4., 0., 0.]],
                edges: vec![MeshEdge {
                    pid: 891,
                    v1: 1,
                    ..MeshEdge::default()
                }],
                ..Mesh::default()
            },
            ..GeometryRun::default()
        };
        let parent_world = DMat4::from_translation(DVec3::new(1., 2., 3.));
        let occurrences = [
            Occurrence {
                run: Some(&parent),
                path: vec![101],
                world: parent_world,
                ordinal: 1,
            },
            Occurrence {
                run: Some(&child),
                path: vec![101, 202],
                world: parent_world * DMat4::from_translation(DVec3::Z),
                ordinal: 2,
            },
        ];
        let dimension = Dimension {
            pid: 301,
            def_index: parent.def_index,
            start: Anchor {
                kind: 5,
                point_m: [0.25, 99., -99.],
                entity: Some(891),
                path: vec![202],
                ..Anchor::default()
            },
            end: Anchor {
                kind: 1,
                point_m: [0., 0., 1.],
                ..Anchor::default()
            },
            offset_m: 0.1,
            text_override: "Деталь\nслева".to_owned(),
            ..Dimension::default()
        };
        let mut hidden = dimension.clone();
        hidden.pid = 302;
        hidden.layer = 9;
        let mut unsupported = dimension.clone();
        unsupported.pid = 303;
        unsupported.start.kind = 7;
        let mut unresolved = dimension.clone();
        unresolved.pid = 304;
        unresolved.start.path = vec![404];
        let model = Model {
            dimensions: vec![dimension, hidden, unsupported, unresolved],
            layers: vec![Layer {
                name: "Скрытый".to_owned(),
                visible: false,
                rgba: [0; 4],
            }],
            layer_links: vec![(9, 0)],
            ..Model::default()
        };
        let dimensions = project(
            &model,
            &Visibility::from_model(&model).unwrap(),
            &occurrences,
        );
        assert_eq!(dimensions.len(), 1);
        let dimension = &dimensions[0];
        assert_eq!(dimension.start, [2000., 4000., -2000.]);
        assert_eq!(dimension.end, [1000., 4000., -2000.]);
        assert_eq!(dimension.value_mm, 1000.);
        assert_eq!(dimension.label.as_deref(), Some("Деталь слева"));
    }

    #[test]
    fn projects_an_embedded_arc_radius_and_uses_the_author_leader_end() {
        let model = Model {
            radial_dimensions: vec![RadialDimension {
                pid: 401,
                arc: Some(Arc {
                    center_m: [0.; 3],
                    normal: [0., 0., 1.],
                    x_axis_m: [0.5, 0., 0.],
                    y_axis_m: [0., 0.5, 0.],
                    radius_m: 0.5,
                    start_rad: 0.,
                    end_rad: std::f64::consts::FRAC_PI_2,
                }),
                leader: [0., -2.],
                ..RadialDimension::default()
            }],
            ..Model::default()
        };
        let visible = Visibility::from_model(&model).unwrap();
        let mut owner = Occurrence {
            run: None,
            world: DMat4::IDENTITY,
            ordinal: 0,
            path: Vec::new(),
        };
        let dimensions = project(&model, &visible, std::slice::from_ref(&owner));
        let [radius] = dimensions.as_slice() else {
            panic!("one radius")
        };
        assert_eq!(radius.kind, "radius");
        assert_eq!(radius.start, [0.; 3]);
        assert_eq!(radius.end, [500., 0., 0.]);
        assert_eq!(radius.value_mm, 500.);
        assert!((radius.line_end[0] - 550.8).abs() < 0.001);
        assert_eq!(radius.label_position, Some(radius.line_end));
        owner.world = DMat4::from_scale(DVec3::new(1., 2., 1.));
        assert!(project(&model, &visible, &[owner]).is_empty());
    }
}
