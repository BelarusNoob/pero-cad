use crate::{Result, material::MAX_TEXTURE_DIMENSION, source::Visibility};
use glam::{DMat3, DMat4, DVec2, DVec3};
use skpwright::{Mesh, MeshEdge, MeshFace, Side, UvXform};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    ops::Range,
};

const EPS: f64 = 1e-10;
const M_PER_INCH: f64 = 0.0254;
const MAX_PLANAR_STRIP_M: f64 = 2.54e-5;
const MAX_FACE_CORNERS: usize = 8_192;
const MIN_ABS_TEXTURE_Q: f32 = 1e-6;
const MAX_ABS_TEXTURE_Q: f32 = 1e6;
const MAX_TEXTURE_FACE_ID: usize = 1 << f32::MANTISSA_DIGITS;
const MAX_AFFINE_UV_ERROR: f64 = 1. / (16. * MAX_TEXTURE_DIMENSION as f64);
pub const TRIANGLE_LIMIT: usize = 800_000;
pub const LINE_LIMIT: usize = 120_000;

pub struct FaceMesh {
    local: Vec<DVec3>,
    vertex_ids: Vec<u32>,
    projected: Vec<DVec2>,
    triangles: Vec<[usize; 3]>,
    normal: DVec3,
}

#[derive(Clone, Copy)]
pub struct Vertex {
    pub position: [f32; 3],
    pub normal: [f32; 3],
    pub uv: [f32; 2],
    pub texture_q: f32,
    pub texture_face: f32,
}

#[derive(Default)]
pub struct FaceUv {
    transform: Option<UvXform>,
    denominator: Option<ProjectiveDenominator>,
    inserted_image: bool,
}

struct ProjectiveDenominator {
    u_axis: DVec3,
    v_axis: DVec3,
    coefficients: DVec3,
}

impl FaceUv {
    pub fn new(
        face: &MeshFace,
        side: Side,
        size: Option<(f64, f64)>,
        inserted_image: bool,
    ) -> Result<Self> {
        let Some(size) = size else {
            return Ok(Self {
                inserted_image,
                ..Self::default()
            });
        };
        let transform = face
            .uv_xform(side, size)
            .ok_or("Некорректная проекция текстуры SKP.")?;
        let denominator = face.texture.as_ref().and_then(|texture| {
            let k = match side {
                Side::Front => &texture.front,
                Side::Back => &texture.back,
            };
            (k[2] != 0. || k[5] != 0.)
                .then(|| ProjectiveDenominator::new(k, DVec3::from_array(face.normal)))
        });
        Ok(Self {
            transform: Some(transform),
            inserted_image,
            denominator,
        })
    }
}

impl ProjectiveDenominator {
    fn new(k: &[f64; 9], normal: DVec3) -> Self {
        // Массив строк SketchUp в DMat3 хранит Kᵀ. Последняя строка обратной матрицы даёт Q.
        let inverse_transpose = DMat3::from_cols_array(k).inverse();
        let coefficients = DVec3::new(
            inverse_transpose.x_axis.z,
            inverse_transpose.y_axis.z,
            inverse_transpose.z_axis.z,
        );
        // Обе стороны используют один локальный базис §4v и координаты грани в дюймах.
        let v_axis = if normal.z.abs() > 1. - 1e-9 {
            DVec3::Y
        } else {
            DVec3::new(
                -normal.z * normal.x,
                -normal.z * normal.y,
                1. - normal.z * normal.z,
            )
            .normalize()
        };
        Self {
            u_axis: v_axis.cross(normal),
            v_axis,
            coefficients,
        }
    }

    fn vertices(
        &self,
        points: &[DVec3],
        uv_at: impl Fn(usize) -> DVec2,
    ) -> Result<Option<Vec<f32>>> {
        let mut values = Vec::with_capacity(points.len());
        let (mut min, mut max) = (f64::INFINITY, 0_f64);
        let (mut uv_min, mut uv_max) =
            (DVec2::splat(f64::INFINITY), DVec2::splat(f64::NEG_INFINITY));
        for (index, &point) in points.iter().enumerate() {
            let inches = point / M_PER_INCH;
            let q = DVec3::new(inches.dot(self.u_axis), inches.dot(self.v_axis), 1.)
                .dot(self.coefficients);
            if !q.is_finite() || q == 0. {
                return Err("Некорректный знаменатель проективной текстуры SKP.");
            }
            min = min.min(q.abs());
            max = max.max(q.abs());
            values.push(q);
            let uv = uv_at(index);
            if !uv.is_finite() {
                return Err("Координаты или текстура SKP выходят за допустимые пределы.");
            }
            uv_min = uv_min.min(uv);
            uv_max = uv_max.max(uv);
        }
        // Верхняя оценка ошибки аффинной интерполяции на грани с Q одного знака.
        let affine_error = (max - min) / min * (uv_max - uv_min).max_element();
        if affine_error <= MAX_AFFINE_UV_ERROR
            && values
                .windows(2)
                .all(|pair| pair[0].is_sign_negative() == pair[1].is_sign_negative())
        {
            return Ok(None);
        }
        let min_allowed = f64::from(MIN_ABS_TEXTURE_Q);
        let max_allowed = f64::from(MAX_ABS_TEXTURE_Q);
        if max / min > max_allowed / min_allowed {
            return Err("Диапазон знаменателя проективной текстуры SKP слишком велик.");
        }
        // Общий масштаб стороны сохраняет отношение UVQ и непрерывность на стыках треугольников.
        let rescale = min < min_allowed || max > max_allowed;
        Ok(Some(
            values
                .into_iter()
                .map(|q| {
                    if rescale {
                        (q / max * max_allowed) as f32
                    } else {
                        q as f32
                    }
                })
                .collect(),
        ))
    }
}

pub fn instance_matrix(values: &[f64; 13]) -> Result<DMat4> {
    if values
        .iter()
        .any(|value| !value.is_finite() || value.abs() > 1e8)
    {
        return Err("Некорректное преобразование экземпляра SKP.");
    }
    let m = DMat4::from_cols_array(&[
        values[0],
        values[3],
        values[6],
        0.,
        values[1],
        values[4],
        values[7],
        0.,
        values[2],
        values[5],
        values[8],
        0.,
        values[9] * M_PER_INCH,
        values[10] * M_PER_INCH,
        values[11] * M_PER_INCH,
        1.,
    ]);
    Ok(m)
}

pub(crate) fn y_up(v: DVec3) -> DVec3 {
    DVec3::new(v.x, v.z, -v.y)
}

pub struct PlacementTransform {
    pub matrix: DMat4,
    normal: DMat3,
    mirror: bool,
}

impl PlacementTransform {
    pub fn new(matrix: DMat4) -> Result<Self> {
        let linear = DMat3::from_mat4(matrix);
        let determinant = linear.determinant();
        if !matrix.is_finite() || !determinant.is_finite() || determinant.abs() < 1e-12 {
            return Err("Экземпляр SKP содержит вырожденное преобразование.");
        }
        Ok(Self {
            matrix,
            normal: linear.inverse().transpose(),
            mirror: determinant < 0.,
        })
    }

    fn normal_for_side(&self, local: DVec3, back: bool) -> Result<[f32; 3]> {
        let normal = (self.normal * local)
            .try_normalize()
            .filter(|n| n.is_finite())
            .ok_or("Некорректная нормаль экземпляра SKP.")?;
        Ok(y_up(if back { -normal } else { normal })
            .as_vec3()
            .to_array())
    }

    pub(crate) fn world_point(&self, local: DVec3) -> DVec3 {
        y_up(self.matrix.transform_point3(local))
    }

    pub(crate) fn world_plane(&self, local: DVec3, constant_mm: f64) -> (DVec3, f64) {
        let normal = self.normal * local;
        let translation_mm = self.matrix.w_axis.truncate() * 1_000.;
        (normal, constant_mm - normal.dot(translation_mm))
    }

    pub fn segment(&self, mesh: &Mesh, edge: &MeshEdge) -> Result<[[f32; 3]; 2]> {
        let endpoint = |index: u32| {
            let local = mesh
                .vertices
                .get(index as usize)
                .ok_or("Некорректный индекс вершины SKP.")?;
            let world = self.world_point(DVec3::from_array(*local));
            if !world.is_finite() || world.abs().max_element() > 1_000. {
                return Err("Координаты ребра SKP выходят за допустимые пределы.");
            }
            Ok(world.as_vec3().to_array())
        };
        let start = endpoint(edge.v0)?;
        let end = endpoint(edge.v1)?;
        if start == end {
            return Err("Самостоятельное ребро SKP вырождено.");
        }
        Ok([start, end])
    }
}

fn ring_area(ring: &[DVec2]) -> f64 {
    (0..ring.len())
        .map(|i| ring[i].perp_dot(ring[(i + 1) % ring.len()]))
        .sum::<f64>()
        / 2.
}

fn point_inside(point: DVec2, ring: &[DVec2]) -> bool {
    let mut inside = false;
    for (i, &a) in ring.iter().enumerate() {
        let b = ring[(i + 1) % ring.len()];
        if (a.y > point.y) != (b.y > point.y)
            && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x
        {
            inside = !inside;
        }
    }
    inside
}

#[derive(Clone, Copy)]
struct Edge2 {
    a: DVec2,
    b: DVec2,
    min: DVec2,
    max: DVec2,
    ring: usize,
    index: usize,
    length: usize,
}

fn edges_cross(a: Edge2, b: Edge2) -> bool {
    let orientation = |a: DVec2, b: DVec2, p: DVec2| (b - a).perp_dot(p - a);
    let on = |e: Edge2, p: DVec2| {
        orientation(e.a, e.b, p).abs() <= EPS
            && p.x >= e.min.x - EPS
            && p.x <= e.max.x + EPS
            && p.y >= e.min.y - EPS
            && p.y <= e.max.y + EPS
    };
    if on(a, b.a) || on(a, b.b) || on(b, a.a) || on(b, a.b) {
        return true;
    }
    orientation(a.a, a.b, b.a) * orientation(a.a, a.b, b.b) < 0.
        && orientation(b.a, b.b, a.a) * orientation(b.a, b.b, a.b) < 0.
}

fn charge(budget: &mut usize, work: usize) -> Result<()> {
    *budget = budget
        .checked_sub(work)
        .ok_or("Контуры SKP слишком сложны для проверки.")?;
    Ok(())
}

fn check_rings(points: &[DVec2], rings: &[Range<usize>], budget: &mut usize) -> Result<()> {
    let mut edges = Vec::with_capacity(points.len());
    for (ring, range) in rings.iter().enumerate() {
        let corners = &points[range.clone()];
        for (index, &a) in corners.iter().enumerate() {
            let b = corners[(index + 1) % corners.len()];
            if a.distance(b) <= EPS {
                return Err("В грани SKP есть ребро нулевой длины.");
            }
            edges.push(Edge2 {
                a,
                b,
                min: a.min(b),
                max: a.max(b),
                ring,
                index,
                length: corners.len(),
            });
        }
    }
    edges.sort_by(|a, b| a.min.x.total_cmp(&b.min.x));
    let mut active = Vec::<Edge2>::new();
    for edge in edges {
        charge(budget, 1 + 2 * active.len())?;
        active.retain(|other| other.max.x + EPS >= edge.min.x);
        for &other in &active {
            if other.max.y + EPS < edge.min.y || edge.max.y + EPS < other.min.y {
                continue;
            }
            let adjacent = edge.ring == other.ring
                && ((edge.index + 1) % edge.length == other.index
                    || (other.index + 1) % other.length == edge.index);
            if adjacent {
                let d = edge.b - edge.a;
                let e = other.b - other.a;
                if d.perp_dot(e).abs() <= EPS && d.dot(e) < 0. {
                    return Err("Контур грани SKP содержит перекрывающиеся рёбра.");
                }
            } else if edges_cross(edge, other) {
                return Err("Контуры грани SKP пересекаются.");
            }
        }
        active.push(edge);
    }
    for (index, range) in rings.iter().enumerate().skip(1) {
        charge(budget, rings[0].len())?;
        if !point_inside(points[range.start], &points[rings[0].clone()]) {
            return Err("Вырез грани SKP выходит за внешний контур.");
        }
        for (other, candidate) in rings.iter().enumerate().skip(1) {
            if index != other {
                charge(budget, candidate.len())?;
                if point_inside(points[range.start], &points[candidate.clone()]) {
                    return Err("Вложенные вырезы грани SKP не поддерживаются.");
                }
            }
        }
    }
    Ok(())
}

fn split_single_bridge(mesh: &Mesh, ring: &[u32], normal: DVec3) -> Option<(Vec<u32>, Vec<u32>)> {
    if ring.len() < 8 {
        return None;
    }
    // У одного шва повторяются ровно две вершины.
    let original_ids: HashSet<_> = ring.iter().copied().collect();
    if original_ids.len() != ring.len() - 2 {
        return None;
    }

    let mut edges = HashMap::with_capacity(ring.len());
    let mut bridge = None;
    for (index, (&from, &to)) in ring.iter().zip(ring.iter().cycle().skip(1)).enumerate() {
        if from == to || edges.insert((from, to), index).is_some() {
            return None;
        }
        if let Some(&reversed) = edges.get(&(to, from))
            && bridge.replace((reversed, index)).is_some()
        {
            return None;
        }
    }
    let (from, to) = bridge?;
    let first = ring[from + 1..to].to_vec();
    let second: Vec<_> = ring[to + 1..]
        .iter()
        .chain(&ring[..from])
        .copied()
        .collect();
    let split_ids: HashSet<_> = first.iter().chain(&second).copied().collect();
    if first.len() < 3 || second.len() < 3 || split_ids != original_ids {
        return None;
    }

    let signed_area = |ids: &[u32]| -> Option<f64> {
        let origin = DVec3::from_array(*mesh.vertices.get(ids[0] as usize)?);
        let area =
            ids.iter()
                .zip(ids.iter().cycle().skip(1))
                .try_fold(0., |sum, (&from, &to)| {
                    let a = DVec3::from_array(*mesh.vertices.get(from as usize)?) - origin;
                    let b = DVec3::from_array(*mesh.vertices.get(to as usize)?) - origin;
                    Some(sum + normal.dot(a.cross(b)))
                })?;
        (area.is_finite() && area != 0.).then_some(area)
    };
    let first_area = signed_area(&first)?;
    let second_area = signed_area(&second)?;
    if first_area.is_sign_positive() == second_area.is_sign_positive()
        || first_area.abs() == second_area.abs()
    {
        return None;
    }
    Some(if first_area.abs() > second_area.abs() {
        (first, second)
    } else {
        (second, first)
    })
}

pub fn triangulate(mesh: &Mesh, face: &MeshFace, budget: &mut usize) -> Result<FaceMesh> {
    let rings = std::iter::once(&face.outer).chain(&face.holes);
    let corners = rings.clone().map(Vec::len).sum::<usize>();
    if corners > MAX_FACE_CORNERS || rings.clone().any(|ring| ring.len() < 3) {
        return Err("Некорректный или слишком длинный контур грани SKP.");
    }
    let normal = DVec3::from_array(face.normal)
        .try_normalize()
        .filter(|n| n.is_finite())
        .ok_or("Некорректная нормаль грани SKP.")?;
    let bridge = split_single_bridge(mesh, &face.outer, normal);
    let outer = bridge
        .as_ref()
        .map_or(face.outer.as_slice(), |(outer, _)| outer);
    let hole = bridge.as_ref().map(|(_, hole)| hole.as_slice());
    let rings = std::iter::once(outer)
        .chain(face.holes.iter().map(Vec::as_slice))
        .chain(hole);
    let axis = if normal.z.abs() < 0.9 {
        DVec3::Z
    } else {
        DVec3::Y
    };
    let u = axis.cross(normal).normalize();
    let v = normal.cross(u);
    let origin = DVec3::from_array(
        *mesh
            .vertices
            .get(outer[0] as usize)
            .ok_or("Некорректный индекс вершины SKP.")?,
    );
    let mut local = Vec::with_capacity(corners);
    let mut vertex_ids = Vec::with_capacity(corners);
    let mut projected = Vec::with_capacity(corners);
    let mut ranges = Vec::with_capacity(face.holes.len() + 1 + usize::from(bridge.is_some()));
    let (mut min_offset, mut max_offset) = (f64::INFINITY, f64::NEG_INFINITY);
    for ring in rings {
        let start = local.len();
        for &index in ring {
            let point = DVec3::from_array(
                *mesh
                    .vertices
                    .get(index as usize)
                    .ok_or("Некорректный индекс вершины SKP.")?,
            );
            if !point.is_finite() || point.abs().max_element() > 1e6 {
                return Err("Некорректная или неплоская грань SKP.");
            }
            let signed_offset = point.dot(normal);
            min_offset = min_offset.min(signed_offset);
            max_offset = max_offset.max(signed_offset);
            local.push(point);
            vertex_ids.push(index);
            let offset = point - origin;
            projected.push(DVec2::new(offset.dot(u), offset.dot(v)));
        }
        ranges.push(start..local.len());
    }
    // Ширина полосы по сохранённой нормали не зависит от начала обхода контура.
    if max_offset - min_offset > MAX_PLANAR_STRIP_M {
        return Err("Некорректная или неплоская грань SKP.");
    }
    check_rings(&projected, &ranges, budget)?;
    let area = ring_area(&projected[ranges[0].clone()]).abs()
        - ranges
            .iter()
            .skip(1)
            .map(|range| ring_area(&projected[range.clone()]).abs())
            .sum::<f64>();
    if area <= 1e-14 {
        return Err("Грань SKP не имеет площади.");
    }
    let holes: Vec<_> = ranges.iter().skip(1).map(|range| range.start).collect();
    let input: Vec<_> = projected
        .iter()
        .flat_map(|point| point.to_array())
        .collect();
    let indices =
        earcutr::earcut(&input, &holes, 2).map_err(|_| "Не удалось построить сетку грани SKP.")?;
    if indices.is_empty() || indices.len() % 3 != 0 || indices.iter().any(|&i| i >= local.len()) {
        return Err("Не удалось построить сетку грани SKP.");
    }
    let mut triangle_area = 0.;
    let mut triangles = Vec::with_capacity(indices.len() / 3);
    for indices in indices.chunks_exact(3) {
        let [a, b, c] = [indices[0], indices[1], indices[2]];
        let cross = (projected[b] - projected[a]).perp_dot(projected[c] - projected[a]);
        // Тонкий треугольник ненулевой площади сохраняет вершины исходного контура.
        if cross == 0. {
            return Err("При разбиении грани SKP получился вырожденный треугольник.");
        }
        triangle_area += cross.abs() / 2.;
        triangles.push(if cross > 0. { [a, b, c] } else { [a, c, b] });
    }
    if (triangle_area - area).abs() > area * 1e-7 + 1e-12 {
        return Err("Сетка не воспроизводит исходный контур грани SKP.");
    }
    Ok(FaceMesh {
        local,
        vertex_ids,
        projected,
        triangles,
        normal,
    })
}

impl FaceMesh {
    pub fn triangle_count(&self) -> usize {
        self.triangles.len()
    }

    pub fn append_vertices(
        &self,
        out: &mut Vec<Vertex>,
        placed: &PlacementTransform,
        back: bool,
        texture: &FaceUv,
        smooth: Option<&BTreeMap<u32, DVec3>>,
    ) -> Result<f64> {
        let normal = placed.normal_for_side(self.normal, back)?;
        let per_corner = smooth
            .map(|smooth| {
                self.vertex_ids
                    .iter()
                    .map(|vertex| match smooth.get(vertex) {
                        Some(normal) => placed.normal_for_side(*normal, back),
                        None => Ok(normal),
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?;
        let point = |index: usize| placed.world_point(self.local[index]);
        let uv = |index: usize| {
            texture
                .transform
                .as_ref()
                .map_or(self.projected[index], |mapping| {
                    DVec2::from_array(mapping.apply(self.local[index].to_array()))
                })
        };
        let denominators = texture
            .denominator
            .as_ref()
            .map(|q| q.vertices(&self.local, &uv))
            .transpose()?
            .flatten();
        let flip_v = texture.inserted_image || denominators.is_some();
        let texture_face = if denominators.is_some() {
            // Все треугольники стороны получают номер её первого треугольника в примитиве.
            let id = out.len() / 3 + 1;
            if id > MAX_TEXTURE_FACE_ID {
                return Err("Идентификатор грани проективной текстуры SKP слишком велик.");
            }
            id as f32
        } else {
            0.
        };
        let mut area = 0.;
        for &[a, b, c] in &self.triangles {
            if let Some(q) = &denominators
                && (q[a].is_sign_negative() != q[b].is_sign_negative()
                    || q[a].is_sign_negative() != q[c].is_sign_negative())
            {
                return Err(
                    "Проективная текстура SKP пересекает нулевой знаменатель внутри грани.",
                );
            }
            let indexes = if placed.mirror ^ back {
                [a, c, b]
            } else {
                [a, b, c]
            };
            let [p, q, r] = indexes.map(point);
            area += (q - p).cross(r - p).length() / 2.;
            for (p, index) in [p, q, r].into_iter().zip(indexes) {
                let uv = uv(index);
                if !p.is_finite()
                    || p.abs().max_element() > 1_000.
                    || !uv.is_finite()
                    || uv.abs().max_element() > 1e6
                {
                    return Err("Координаты или текстура SKP выходят за допустимые пределы.");
                }
                let mut uv = uv.as_vec2().to_array();
                if flip_v {
                    uv[1] = 1. - uv[1];
                }
                out.push(Vertex {
                    position: p.as_vec3().to_array(),
                    normal: per_corner.as_ref().map_or(normal, |normals| normals[index]),
                    uv,
                    texture_q: denominators.as_ref().map_or(1., |values| values[index]),
                    texture_face,
                });
            }
        }
        Ok(area)
    }
}

pub(crate) fn component_root(roots: &mut [usize], mut index: usize) -> usize {
    while roots[index] != index {
        roots[index] = roots[roots[index]];
        index = roots[index];
    }
    index
}

pub fn connected_faces(mesh: &Mesh, faces: &[usize]) -> Vec<Vec<usize>> {
    let mut roots: Vec<_> = (0..faces.len()).collect();
    let mut edges = BTreeMap::<(u32, u32), usize>::new();
    for (slot, &face) in faces.iter().enumerate() {
        let face = &mesh.faces[face];
        for ring in std::iter::once(&face.outer).chain(&face.holes) {
            for (i, &a) in ring.iter().enumerate() {
                let b = ring[(i + 1) % ring.len()];
                let key = (a.min(b), a.max(b));
                if let Some(&other) = edges.get(&key) {
                    let left = component_root(&mut roots, slot);
                    let right = component_root(&mut roots, other);
                    roots[left.max(right)] = left.min(right);
                } else {
                    edges.insert(key, slot);
                }
            }
        }
    }
    let mut groups = BTreeMap::<usize, Vec<usize>>::new();
    for (slot, &face) in faces.iter().enumerate() {
        groups
            .entry(component_root(&mut roots, slot))
            .or_default()
            .push(face);
    }
    groups.into_values().collect()
}

pub fn standalone_edges<'a>(mesh: &'a Mesh, visible: &Visibility) -> Result<Vec<&'a MeshEdge>> {
    if mesh.edges.is_empty() {
        return Ok(Vec::new());
    }
    let key = |a: u32, b: u32| (a.min(b), a.max(b));
    // Учитываем контуры всех сохранённых граней, чтобы скрытая грань не стала отдельным каркасом.
    let mut boundaries = BTreeSet::new();
    for face in &mesh.faces {
        for ring in std::iter::once(&face.outer).chain(&face.holes) {
            for (&a, &b) in ring.iter().zip(ring.iter().cycle().skip(1)) {
                boundaries.insert(key(a, b));
            }
        }
    }
    let mut edges = Vec::new();
    for edge in &mesh.edges {
        if !edge.soft
            && !boundaries.contains(&key(edge.v0, edge.v1))
            && visible.visible(edge.hidden, edge.pid, edge.layer)?
        {
            if edges.len() == LINE_LIMIT {
                return Err("В обзоре поддерживается до 120 000 самостоятельных рёбер SKP.");
            }
            edges.push(edge);
        }
    }
    Ok(edges)
}

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod test_support;

#[cfg(test)]
mod bridge_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn warped_quad(strip_m: f64) -> (Mesh, MeshFace) {
        let half = strip_m * 0.5;
        let mesh = Mesh {
            vertices: vec![
                [0., 0., -half],
                [0.4, 0., half],
                [0.4, 0.3, -half],
                [0., 0.3, half],
            ],
            ..Default::default()
        };
        let face = MeshFace {
            outer: vec![0, 1, 2, 3],
            normal: [0., 0., 1.],
            ..Default::default()
        };
        (mesh, face)
    }

    fn assert_original_vertices(mesh: &Mesh, face: &MeshFace, shape: &FaceMesh) {
        assert_eq!(shape.vertex_ids, face.outer);
        let original: Vec<_> = face
            .outer
            .iter()
            .map(|&id| mesh.vertices[id as usize])
            .collect();
        let preserved: Vec<_> = shape.local.iter().map(|point| point.to_array()).collect();
        assert_eq!(preserved, original);
        assert!(
            shape
                .normal
                .abs_diff_eq(DVec3::from_array(face.normal).normalize(), 1e-15)
        );
    }

    #[test]
    fn admits_planar_strip_up_to_inclusive_limit_without_moving_vertices() {
        for width in [2.54e-5 - 1e-9, 2.54e-5] {
            let (mesh, mut face) = warped_quad(width);
            for _ in 0..face.outer.len() {
                let shape = triangulate(&mesh, &face, &mut 2_000).unwrap();
                assert_original_vertices(&mesh, &face, &shape);
                assert_eq!(shape.triangle_count(), 2);
                assert!((ring_area(&shape.projected) - 0.12).abs() <= 1e-12);
                face.outer.rotate_left(1);
            }
        }
    }

    #[test]
    fn rejects_planar_strip_over_limit_even_when_both_sides_are_within_limit() {
        for width in [2.54e-5 + 1e-9, 4e-5] {
            let (mesh, face) = warped_quad(width);
            assert_eq!(
                triangulate(&mesh, &face, &mut 2_000).err(),
                Some("Некорректная или неплоская грань SKP.")
            );
        }
    }

    #[test]
    fn counts_strip_width_across_disjoint_holes() {
        let inside = 1.2e-5;
        let mut mesh = Mesh {
            vertices: vec![
                [0., 0., 0.],
                [1., 0., 0.],
                [1., 1., 0.],
                [0., 1., 0.],
                [0.12, 0.2, -inside],
                [0.12, 0.4, -inside],
                [0.32, 0.4, -inside],
                [0.32, 0.2, -inside],
                [0.58, 0.5, inside],
                [0.58, 0.7, inside],
                [0.78, 0.7, inside],
                [0.78, 0.5, inside],
            ],
            ..Default::default()
        };
        let face = MeshFace {
            outer: vec![0, 1, 2, 3],
            holes: vec![vec![4, 5, 6, 7], vec![8, 9, 10, 11]],
            ..Default::default()
        };
        let accepted = triangulate(&mesh, &face, &mut 2_000).unwrap();
        assert_eq!(accepted.triangle_count(), 14);

        for vertex in &mut mesh.vertices[4..8] {
            vertex[2] = -2e-5;
        }
        for vertex in &mut mesh.vertices[8..12] {
            vertex[2] = 2e-5;
        }
        assert_eq!(
            triangulate(&mesh, &face, &mut 2_000).err(),
            Some("Некорректная или неплоская грань SKP.")
        );
    }

    #[test]
    fn keeps_tilted_strip_decision_when_the_first_vertex_changes() {
        let mesh = Mesh {
            vertices: vec![
                [0., 0., 0.],
                [0.2, 0., -0.19996407897551574],
                [0.2, 1., -0.2],
                [0., 1., 0.000035921024484276616],
            ],
            ..Default::default()
        };
        let mut face = MeshFace {
            outer: vec![0, 1, 2, 3],
            normal: [1., 0., 1.],
            ..Default::default()
        };
        let decisions: Vec<_> = (0..face.outer.len())
            .map(|_| {
                let result = triangulate(&mesh, &face, &mut 2_000);
                if let Ok(ref shape) = result {
                    assert_original_vertices(&mesh, &face, shape);
                }
                face.outer.rotate_left(1);
                result.err()
            })
            .collect();
        assert!(
            decisions.iter().all(|decision| *decision == decisions[0]),
            "{decisions:?}"
        );
        assert!(
            decisions[0].is_none() || decisions[0] == Some("Некорректная или неплоская грань SKP.")
        );
    }

    #[test]
    fn rejects_crossing_contour_inside_planar_strip() {
        let (mesh, mut face) = warped_quad(2.54e-5);
        face.outer = vec![0, 2, 1, 3];
        assert_eq!(
            triangulate(&mesh, &face, &mut 2_000).err(),
            Some("Контуры грани SKP пересекаются.")
        );
    }

    #[test]
    fn preserves_vertices_and_collada_uv_of_native_theater_faces() {
        let model =
            crate::source::decode(&test_support::fixture("third-party", "theater-2017.skp"))
                .unwrap();
        let visibility = Visibility::from_model(&model).unwrap();
        // Лицевые UV из COLLADA с учётом порядка соответствующих вершин SKP.
        let faces = [
            (
                40617,
                [
                    [-0.6426201, -0.5586554],
                    [-0.6426201, -0.5386901],
                    [-0.6426573, -0.5386901],
                    [-1.2185653, -0.5386901],
                    [-1.2185653, -0.5586554],
                ],
            ),
            (
                45162,
                [
                    [-12.1091448, 8.6142377],
                    [-12.1100279, 8.6142327],
                    [-12.1100281, 8.6140446],
                    [-12.1085355, 8.4673984],
                    [-12.1076529, 8.4674074],
                ],
            ),
            (
                45276,
                [
                    [10.7839119, 8.3945585],
                    [10.7847948, 8.3945385],
                    [10.7848003, 8.3947265],
                    [10.7874795, 8.5413558],
                    [10.7865969, 8.5413719],
                ],
            ),
        ];
        for (pid, expected_uvs) in faces {
            let (mesh, face) = model
                .geometry
                .iter()
                .find_map(|run| {
                    run.mesh
                        .faces
                        .iter()
                        .find(|face| face.pid == pid)
                        .map(|face| (&run.mesh, face))
                })
                .expect("Грань сохранённого нативного исходника");
            assert!(
                visibility
                    .visible(face.hidden, face.pid, face.layer)
                    .unwrap()
            );
            let shape = triangulate(mesh, face, &mut 10_000).unwrap();
            assert_original_vertices(mesh, face, &shape);
            let size = model.applied_size_of(face.front_material.unwrap()).unwrap();
            let uv = FaceUv::new(face, Side::Front, Some(size), false)
                .unwrap()
                .transform
                .unwrap();
            assert_eq!(shape.local.len(), expected_uvs.len());
            for (point, expected) in shape.local.iter().zip(expected_uvs) {
                let actual = DVec2::from_array(uv.apply(point.to_array()));
                assert!(
                    actual.abs_diff_eq(DVec2::from_array(expected), 1e-7),
                    "Расхождение UV у грани {pid}"
                );
            }
        }
    }

    fn vertical_texture(tilt: f64, texture_scale: f64) -> (Mesh, MeshFace) {
        let mesh = Mesh {
            vertices: vec![[0., 0., 0.], [1., 0., 0.], [0., 0., 1.]],
            ..Default::default()
        };
        let affine = [1., 0., 0., 0., 1., 0., 0., 0., 1.];
        let projective = [1., 0., tilt, 0., 1., 0., 0., 0., 1.].map(|value| value * texture_scale);
        let face = MeshFace {
            outer: vec![0, 1, 2],
            normal: [0., -1., 0.],
            texture: Some(Box::new(skpwright::FaceTexture {
                front: projective,
                back: affine,
                front_extra: [0.; 3],
                back_extra: [0.; 3],
                front_pins: Vec::new(),
                back_pins: Vec::new(),
                flags: [0, 1],
            })),
            ..Default::default()
        };
        (mesh, face)
    }

    #[test]
    fn keeps_local_signed_denominators_under_reflected_placement_and_common_scale() {
        let (mesh, face) = vertical_texture(0.01, -1e8);
        let shape = triangulate(&mesh, &face, &mut 2_000).unwrap();
        let placement = PlacementTransform::new(
            DMat4::from_translation(DVec3::new(4., 2., 3.))
                * DMat4::from_scale(DVec3::new(-2., 3., 4.)),
        )
        .unwrap();
        let uv = FaceUv::new(&face, Side::Front, Some((120., 48.)), false).unwrap();
        let mut vertices = Vec::new();
        shape
            .append_vertices(&mut vertices, &placement, false, &uv, None)
            .unwrap();
        let q = 1. - 0.01 / M_PER_INCH;
        let reflected_x = vertices
            .iter()
            .find(|vertex| vertex.position == [2., 3., -2.])
            .unwrap();
        let origin = vertices
            .iter()
            .find(|vertex| vertex.position == [4., 3., -2.])
            .unwrap();
        assert_eq!(origin.texture_q, -MAX_ABS_TEXTURE_Q);
        assert!((f64::from(reflected_x.texture_q / origin.texture_q) - q).abs() < 1e-6);
        assert!((f64::from(reflected_x.uv[0]) - 1. / M_PER_INCH / q / 120.).abs() < 1e-6);
        assert_eq!(reflected_x.uv[1], 1.);
    }

    #[test]
    fn rejects_a_texture_pole_crossing_a_triangle() {
        let (mesh, face) = vertical_texture(0.05, 1.);
        let shape = triangulate(&mesh, &face, &mut 2_000).unwrap();
        let placement = PlacementTransform::new(DMat4::IDENTITY).unwrap();
        let uv = FaceUv::new(&face, Side::Front, Some((120., 48.)), false).unwrap();
        assert_eq!(
            shape
                .append_vertices(&mut Vec::new(), &placement, false, &uv, None)
                .err(),
            Some("Проективная текстура SKP пересекает нулевой знаменатель внутри грани."),
        );
    }

    fn cutout(shift: f64) -> (Mesh, MeshFace) {
        let mesh = Mesh {
            vertices: vec![
                [0., 0., 0.],
                [1., 0., 0.],
                [1., 1., 0.],
                [0., 1., 0.],
                [0.2 + shift, 0.2, 0.],
                [0.2 + shift, 0.4, 0.],
                [0.4 + shift, 0.4, 0.],
                [0.4 + shift, 0.2, 0.],
            ],
            ..Default::default()
        };
        let face = MeshFace {
            outer: vec![0, 1, 2, 3],
            holes: vec![vec![4, 5, 6, 7]],
            ..Default::default()
        };
        (mesh, face)
    }

    #[test]
    fn triangulates_a_face_without_filling_the_inner_ring() {
        let (mesh, face) = cutout(0.);
        let generated = triangulate(&mesh, &face, &mut 2_000).unwrap();
        let placement = PlacementTransform::new(DMat4::IDENTITY).unwrap();
        let mut vertices = Vec::new();
        let area = generated
            .append_vertices(&mut vertices, &placement, false, &FaceUv::default(), None)
            .unwrap();
        assert_eq!(generated.triangle_count(), 8);
        assert!((area - 0.96).abs() < 1e-12);
    }

    #[test]
    fn labels_each_projective_side_of_a_face_with_a_hole() {
        let (mesh, mut face) = cutout(0.);
        let (_, textured) = vertical_texture(0.01, 1.);
        let mut texture = textured.texture.unwrap();
        texture.back = texture.front;
        face.texture = Some(texture);
        face.normal = [0., 0., 1.];
        let generated = triangulate(&mesh, &face, &mut 2_000).unwrap();
        let placement = PlacementTransform::new(DMat4::IDENTITY).unwrap();
        for (side, back) in [(Side::Front, false), (Side::Back, true)] {
            let uv = FaceUv::new(&face, side, Some((120., 48.)), false).unwrap();
            let mut vertices = Vec::new();
            let area = generated
                .append_vertices(&mut vertices, &placement, back, &uv, None)
                .unwrap();
            assert_eq!(vertices.len(), 24);
            assert!((area - 0.96).abs() < 1e-12);
            assert!(vertices.iter().all(|vertex| vertex.texture_face == 1.));
            assert!(vertices.iter().any(|vertex| vertex.texture_q != 1.));
        }
    }

    #[test]
    fn preserves_native_thin_triangle_along_the_contour() {
        let bytes = test_support::fixture("2017", "house.skp");
        let model = skpwright::Model::parse(&bytes).unwrap();
        let (mesh, face) = model
            .geometry
            .iter()
            .find_map(|run| {
                run.mesh
                    .faces
                    .iter()
                    .find(|face| face.pid == 704524)
                    .map(|face| (&run.mesh, face))
            })
            .expect("Исходная грань 704524 в нативном файле SketchUp");
        let generated = triangulate(mesh, face, &mut 2_000).unwrap();
        assert_eq!(generated.triangle_count(), 4);
        assert!(generated.triangles.iter().any(|triangle| {
            let mut ids = triangle.map(|index| generated.vertex_ids[index]);
            ids.sort_unstable();
            ids == [5, 13, 14]
        }));
    }

    #[test]
    fn rejects_zero_area_and_self_intersecting_contours() {
        for (vertices, error) in [
            (
                vec![[0., 0., 0.], [1., 0., 0.], [2., 0., 0.]],
                "Контур грани SKP содержит перекрывающиеся рёбра.",
            ),
            (
                vec![[0., 0., 0.], [1., 1., 0.], [0., 1., 0.], [1., 0., 0.]],
                "Контуры грани SKP пересекаются.",
            ),
        ] {
            let face = MeshFace {
                outer: (0..vertices.len() as u32).collect(),
                ..Default::default()
            };
            let mesh = Mesh {
                vertices,
                ..Default::default()
            };
            assert_eq!(triangulate(&mesh, &face, &mut 2_000).err(), Some(error));
        }
    }

    #[test]
    fn rejects_a_crossing_hole_and_short_contour_budget() {
        let (mesh, face) = cutout(0.7);
        assert!(
            triangulate(&mesh, &face, &mut 2_000)
                .err()
                .unwrap()
                .contains("пересекаются")
        );
        let (mesh, face) = cutout(0.);
        assert!(
            triangulate(&mesh, &face, &mut 1)
                .err()
                .unwrap()
                .contains("сложны")
        );
    }
}
