use crate::geometry::{PlacementTransform, y_up};
use crate::material::material_id;
use glam::DVec3;
use serde::Serialize;
use skpwright::{DefinitionKind, Dictionary, GeometryRun, Mesh, MeshFace, Model, Owner, Value};
use std::collections::{BTreeSet, HashMap, hash_map::Entry};
use std::hash::Hash;

const OCL: &str = "ladb_opencutlist";
const STOCK_LIMIT_MM: f64 = 1_000_000.;
const SIZE_TOLERANCE_MM: f64 = 0.0001;
const POINT_TOLERANCE_M: f64 = SIZE_TOLERANCE_MM * 0.001;
const AXIS_TOLERANCE: f64 = 1e-8;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Production {
    origin: [f64; 3],
    axes: [[f64; 3]; 3],
    size_mm: [f64; 3],
    allowance_mm: [f64; 3],
    grained: bool,
    edges: Vec<ProductionEdge>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProductionEdge {
    segment_index: usize,
    material_id: String,
    thickness_mm: f64,
    width_mm: f64,
    decrement: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    length_increase_mm: Option<f64>,
}

struct SheetStock {
    allowance_mm: [f64; 3],
    thicknesses_mm: Vec<f64>,
    grained: bool,
}

struct EdgeStock {
    thickness_mm: f64,
    widths_mm: Vec<f64>,
    width_increase_mm: f64,
    decrement: bool,
    length_increase_mm: Option<f64>,
}

enum Stock {
    Sheet(SheetStock),
    Edge(EdgeStock),
}

pub(crate) struct OclSource {
    /// Ключи размещения, которым однозначно соответствуют определения с закреплёнными осями.
    locked_definitions: HashMap<u32, bool>,
    /// Ключи назначения материала, а не порядковые номера в таблице материалов.
    stock: HashMap<u16, Stock>,
}

fn unique_index<K: Eq + Hash, V>(
    entries: impl IntoIterator<Item = (K, V)>,
) -> HashMap<K, Option<V>> {
    let mut result = HashMap::new();
    for (key, value) in entries {
        match result.entry(key) {
            Entry::Vacant(slot) => {
                slot.insert(Some(value));
            }
            Entry::Occupied(mut slot) => {
                *slot.get_mut() = None;
            }
        }
    }
    result
}

fn unique_value<'a>(dict: &'a Dictionary, name: &str) -> Option<Option<&'a Value>> {
    let mut values = dict
        .entries
        .iter()
        .filter_map(|(key, value)| (key == name).then_some(value));
    let value = values.next();
    values.next().is_none().then_some(value)
}

fn value<'a>(dict: &'a Dictionary, name: &str) -> Option<&'a Value> {
    unique_value(dict, name)?
}

fn boolean(dict: &Dictionary, name: &str) -> Option<bool> {
    let Value::Bool(flag) = value(dict, name)? else {
        return None;
    };
    Some(*flag)
}

fn mm(text: &str) -> Option<f64> {
    let number = text.trim().strip_suffix("mm")?.trim();
    let (whole, decimal) = number
        .split_once('.')
        .map_or((number, None), |(whole, decimal)| (whole, Some(decimal)));
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit());
    if number.len() > 24 || !digits(whole) || decimal.is_some_and(|part| !digits(part)) {
        return None;
    }
    let value = number.parse::<f64>().ok()?;
    (0.0..=STOCK_LIMIT_MM).contains(&value).then_some(value)
}

fn dimension(dict: &Dictionary, name: &str) -> Option<f64> {
    let Value::Text(value) = value(dict, name)? else {
        return None;
    };
    mm(value)
}

fn standards(dict: &Dictionary, name: &str) -> Option<Vec<f64>> {
    let Value::Text(value) = value(dict, name)? else {
        return None;
    };
    if value.len() > 4_096 {
        return None;
    }
    value
        .split(';')
        .map(|field| mm(field).filter(|&value| value > 0.))
        .collect()
}

fn stock(dict: &Dictionary) -> Option<Stock> {
    match value(dict, "type")? {
        Value::Int(2) => Some(Stock::Sheet(SheetStock {
            allowance_mm: [
                dimension(dict, "length_increase")?,
                dimension(dict, "width_increase")?,
                dimension(dict, "thickness_increase")?,
            ],
            thicknesses_mm: standards(dict, "std_thicknesses")?,
            grained: boolean(dict, "grained")?,
        })),
        Value::Int(4) => Some(Stock::Edge(EdgeStock {
            thickness_mm: dimension(dict, "thickness").filter(|&size| size > 0.)?,
            widths_mm: standards(dict, "std_widths")?,
            width_increase_mm: dimension(dict, "width_increase")?,
            decrement: boolean(dict, "edge_decremented")?,
            length_increase_mm: dimension(dict, "length_increase"),
        })),
        _ => None,
    }
}

fn locked_grain_override(dict: &Dictionary) -> Option<bool> {
    if !boolean(dict, "orientation_locked_on_axis")? {
        return None;
    }
    // У многослойной плиты OpenCutList подбирает заготовку по толщине слоя.
    if !matches!(
        unique_value(dict, "thickness_layer_count")?,
        None | Some(Value::Int(1))
    ) {
        return None;
    }
    match unique_value(dict, "ignore_grain_direction")? {
        None => Some(false),
        Some(Value::Bool(flag)) => Some(*flag),
        _ => None,
    }
}

impl OclSource {
    pub(crate) fn new(model: &Model) -> Self {
        let dictionaries = unique_index(model.dictionaries.iter().flat_map(|owner| {
            owner
                .dictionaries
                .iter()
                .filter(|dict| dict.name == OCL)
                .map(|dict| (owner.owner, dict))
        }));
        let dictionary = |owner| dictionaries.get(&owner).copied().flatten();
        let locked_definitions = unique_index(model.definition_links.iter().copied())
            .into_iter()
            .filter_map(|(key, index)| {
                let index = index?;
                if model.definitions.get(index)?.kind != DefinitionKind::Component {
                    return None;
                }
                Some((
                    key,
                    locked_grain_override(dictionary(Owner::Definition(index))?)?,
                ))
            })
            .collect();
        let stock = unique_index(model.material_links.iter().copied())
            .into_iter()
            .filter_map(|(slot, index)| {
                let index = index?;
                model.materials.get(index)?;
                Some((slot, stock(dictionary(Owner::Material(index))?)?))
            })
            .collect();
        Self {
            locked_definitions,
            stock,
        }
    }

    pub(crate) fn panel(
        &self,
        run: &GeometryRun,
        transform: &PlacementTransform,
        inherited: u16,
    ) -> Option<(u16, Production)> {
        let key = u32::try_from(run.def_index?).ok()?;
        let ignore_grain = *self.locked_definitions.get(&key)?;
        if !run.placed.is_empty() {
            return None;
        }
        let (axes, mirrored) = rigid_axes(transform)?;
        let (mut origin_m, size_mm, faces) = rectangular_shell(&run.mesh)?;
        let front = |index: usize| faces[index].front_material.filter(|&slot| slot != 0);
        let back = |index: usize| {
            faces[index]
                .back_material
                .filter(|&slot| slot != 0)
                .unwrap_or(inherited)
        };
        let sheet = front(4).unwrap_or(inherited);
        let Stock::Sheet(stock) = self.stock.get(&sheet)? else {
            return None;
        };
        if (inherited != 0 && inherited != sheet)
            || front(5).unwrap_or(inherited) != sheet
            || back(4) != sheet
            || back(5) != sheet
            || !stock.thicknesses_mm.iter().any(|&thickness| {
                (thickness - (size_mm[2] + stock.allowance_mm[2])).abs() < SIZE_TOLERANCE_MM
            })
        {
            return None;
        }
        let mut edges = Vec::new();
        let mut decrements = [0.; 2];
        // В сцене прямоугольник начинается с Y−, затем идёт X+, Y+, X−.
        let mut sides = [2, 1, 3, 0];
        if mirrored {
            // Обращённая ось X начинается на исходном торце X+.
            origin_m.x += size_mm[0] / 1_000.;
            sides.swap(1, 3);
        }
        for (segment_index, side) in sides.into_iter().enumerate() {
            let slot = front(side)?;
            let reverse_slot = back(side);
            if slot == sheet && reverse_slot == sheet {
                continue;
            }
            let Stock::Edge(edge) = self.stock.get(&slot)? else {
                return None;
            };
            if reverse_slot != sheet && reverse_slot != slot {
                return None;
            }
            let target = size_mm[2] + edge.width_increase_mm;
            let width_mm = edge
                .widths_mm
                .iter()
                .copied()
                .filter(|width| *width + SIZE_TOLERANCE_MM >= target)
                .min_by(f64::total_cmp)?;
            if edge.decrement {
                decrements[side / 2] += edge.thickness_mm;
            }
            edges.push(ProductionEdge {
                segment_index,
                material_id: material_id(slot),
                thickness_mm: edge.thickness_mm,
                width_mm,
                decrement: edge.decrement,
                length_increase_mm: edge.length_increase_mm,
            });
        }
        if decrements
            .iter()
            .zip(size_mm)
            .any(|(&sum, size)| sum >= size)
        {
            return None;
        }
        Some((
            sheet,
            Production {
                origin: (transform.world_point(origin_m) * 1_000.).to_array(),
                axes,
                size_mm,
                allowance_mm: stock.allowance_mm,
                grained: stock.grained && !ignore_grain,
                edges,
            },
        ))
    }
}

fn rigid_axes(transform: &PlacementTransform) -> Option<([[f64; 3]; 3], bool)> {
    let [u, v, n] =
        [DVec3::X, DVec3::Y, DVec3::Z].map(|axis| transform.matrix.transform_vector3(axis));
    if [u, v, n]
        .iter()
        .any(|axis| (axis.length_squared() - 1.).abs() > AXIS_TOLERANCE)
        || [u.dot(v), u.dot(n), v.dot(n)]
            .iter()
            .any(|dot| dot.abs() > AXIS_TOLERANCE)
    {
        return None;
    }
    let mirrored = u.cross(v).dot(n) < 0.;
    let u = if mirrored { -u } else { u };
    Some((
        [u, v, n].map(|axis| y_up(axis.normalize()).to_array()),
        mirrored,
    ))
}

fn rectangular_shell(mesh: &Mesh) -> Option<(DVec3, [f64; 3], [&MeshFace; 6])> {
    if mesh.vertices.len() != 8 || mesh.faces.len() != 6 || mesh.edges.len() != 12 {
        return None;
    }
    let mut min = DVec3::splat(f64::INFINITY);
    let mut max = DVec3::splat(f64::NEG_INFINITY);
    for &point in &mesh.vertices {
        let point = DVec3::from_array(point);
        if !point.is_finite() {
            return None;
        }
        min = min.min(point);
        max = max.max(point);
    }
    let size_mm = ((max - min) * 1_000.).to_array();
    if size_mm
        .iter()
        .any(|&size| size <= SIZE_TOLERANCE_MM * 2. || size > STOCK_LIMIT_MM)
    {
        return None;
    }
    let mut corner_bits = [0_u8; 8];
    let mut seen = 0_u8;
    for (index, point) in mesh.vertices.iter().enumerate() {
        let mut bits = 0;
        for axis in 0..3 {
            if (point[axis] - max[axis]).abs() <= POINT_TOLERANCE_M {
                bits |= 1 << axis;
            } else if (point[axis] - min[axis]).abs() > POINT_TOLERANCE_M {
                return None;
            }
        }
        let bit = 1_u8 << bits;
        if (seen & bit) != 0 {
            return None;
        }
        seen |= bit;
        corner_bits[index] = bits;
    }
    let mut sides = [None; 6];
    let mut face_edges = BTreeSet::new();
    for face in &mesh.faces {
        let &[a, b, c, d] = face.outer.as_slice() else {
            return None;
        };
        if !face.holes.is_empty() || face.hidden {
            return None;
        }
        let corners = [
            *corner_bits.get(a as usize)?,
            *corner_bits.get(b as usize)?,
            *corner_bits.get(c as usize)?,
            *corner_bits.get(d as usize)?,
        ];
        let shared_bits = corners.iter().fold(0b111, |bits, &corner| bits & corner);
        let differing = corners.iter().fold(0, |bits, &corner| bits | corner) ^ shared_bits;
        if differing.count_ones() != 2
            || corners
                .iter()
                .enumerate()
                .any(|(i, &corner)| (corner ^ corners[(i + 1) % 4]).count_ones() != 1)
            || corners
                .iter()
                .fold(0_u8, |mask, corner| mask | (1 << corner))
                .count_ones()
                != 4
        {
            return None;
        }
        let axis = (differing ^ 0b111).trailing_zeros() as usize;
        let positive = (shared_bits & (1 << axis)) != 0;
        let side = axis * 2 + usize::from(positive);
        let expected = [DVec3::X, DVec3::Y, DVec3::Z][axis] * if positive { 1. } else { -1. };
        let [p, q, r] = [a, b, c].map(|i| DVec3::from_array(mesh.vertices[i as usize]));
        let winding = (q - p).cross(r - p).try_normalize()?;
        let normal = DVec3::from_array(face.normal);
        if !normal.is_finite()
            || normal.distance(expected) > AXIS_TOLERANCE
            || winding.distance(expected) > AXIS_TOLERANCE
            || sides[side].replace(face).is_some()
        {
            return None;
        }
        for (start, end) in [(a, b), (b, c), (c, d), (d, a)] {
            face_edges.insert((start.min(end), start.max(end)));
        }
    }
    let saved_edges: BTreeSet<_> = mesh
        .edges
        .iter()
        .map(|edge| (edge.v0.min(edge.v1), edge.v0.max(edge.v1)))
        .collect();
    if face_edges.len() != 12 || saved_edges != face_edges {
        return None;
    }
    let [Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)] = sides else {
        return None;
    };
    Some((min, size_mm, [a, b, c, d, e, f]))
}
