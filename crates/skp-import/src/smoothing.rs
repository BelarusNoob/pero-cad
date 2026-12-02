use crate::{
    Result,
    geometry::{TRIANGLE_LIMIT, component_root},
};
use glam::DVec3;
use skpwright::Mesh;
use std::collections::BTreeMap;

const MAX_SMOOTH_CORNERS: usize = TRIANGLE_LIMIT * 3;
const TOO_MANY: &str = "Слишком много сглаживаемых вершин SKP для просмотра.";
type Corner = (usize, u32);
pub type CornerNormals = BTreeMap<usize, BTreeMap<u32, DVec3>>;

#[derive(Default)]
enum IncidentFaces {
    #[default]
    None,
    One(usize, bool),
    Pair(usize, usize),
    Ambiguous,
}

impl IncidentFaces {
    fn add(&mut self, face: usize, forward: bool) {
        *self = match *self {
            Self::None => Self::One(face, forward),
            Self::One(other, previous) if other != face && forward != previous => {
                Self::Pair(other, face)
            }
            _ => Self::Ambiguous,
        };
    }
}

#[derive(Default)]
struct SmoothEdge {
    native_records: u8,
    faces: IncidentFaces,
}

fn linked_corner(
    corners: &mut BTreeMap<Corner, usize>,
    parents: &mut Vec<usize>,
    corner: Corner,
) -> Result<usize> {
    match corners.entry(corner) {
        std::collections::btree_map::Entry::Occupied(existing) => Ok(*existing.get()),
        std::collections::btree_map::Entry::Vacant(slot) => {
            let index = parents.len();
            if index == MAX_SMOOTH_CORNERS {
                return Err(TOO_MANY);
            }
            slot.insert(index);
            parents.push(index);
            Ok(index)
        }
    }
}

pub fn smooth_normals(mesh: &Mesh, visible_faces: &[usize]) -> Result<CornerNormals> {
    let mut normals = CornerNormals::new();
    if visible_faces.len() < 2 {
        return Ok(normals);
    }
    let key = |a: u32, b: u32| (a.min(b), a.max(b));
    let mut marked = BTreeMap::<(u32, u32), SmoothEdge>::new();
    for edge in mesh
        .edges
        .iter()
        .filter(|edge| edge.smooth && edge.v0 != edge.v1)
    {
        marked.entry(key(edge.v0, edge.v1)).or_default();
        if marked.len() > MAX_SMOOTH_CORNERS {
            return Err(TOO_MANY);
        }
    }
    if marked.is_empty() {
        return Ok(normals);
    }
    for edge in &mesh.edges {
        if let Some(mark) = marked.get_mut(&key(edge.v0, edge.v1)) {
            mark.native_records = mark.native_records.saturating_add(1);
        }
    }
    marked.retain(|_, mark| mark.native_records == 1);
    if marked.is_empty() {
        return Ok(normals);
    }

    // Учитываем и скрытые грани, чтобы третья грань не стала незаметным участником пары.
    for (index, face) in mesh.faces.iter().enumerate() {
        for ring in std::iter::once(&face.outer).chain(&face.holes) {
            for (position, &from) in ring.iter().enumerate() {
                let to = ring[(position + 1) % ring.len()];
                if let Some(mark) = marked.get_mut(&key(from, to)) {
                    mark.faces.add(index, from < to);
                }
            }
        }
    }

    let mut visible = vec![false; mesh.faces.len()];
    for &face in visible_faces {
        visible[face] = true;
    }
    let mut corners = BTreeMap::new();
    let mut parents = Vec::new();
    for ((start, end), mark) in marked {
        let IncidentFaces::Pair(a, b) = mark.faces else {
            continue;
        };
        if !visible[a] || !visible[b] {
            continue;
        }
        // Связываем углы только у общего конца исходного ребра, без склейки по координатам.
        for vertex in [start, end] {
            let left = linked_corner(&mut corners, &mut parents, (a, vertex))?;
            let right = linked_corner(&mut corners, &mut parents, (b, vertex))?;
            let left = component_root(&mut parents, left);
            let right = component_root(&mut parents, right);
            parents[left.max(right)] = left.min(right);
        }
    }

    let mut sums = vec![DVec3::ZERO; parents.len()];
    for (&(face, _), &index) in &corners {
        let normal = DVec3::from_array(mesh.faces[face].normal)
            .try_normalize()
            .filter(|value| value.is_finite())
            .ok_or("Некорректная нормаль грани SKP.")?;
        sums[component_root(&mut parents, index)] += normal;
    }
    for sum in &mut sums {
        if sum.length_squared() > 1e-12 {
            *sum = sum.normalize();
        } else {
            *sum = DVec3::ZERO;
        }
    }
    for ((face, vertex), index) in corners {
        let normal = sums[component_root(&mut parents, index)];
        if normal != DVec3::ZERO {
            normals.entry(face).or_default().insert(vertex, normal);
        }
    }
    Ok(normals)
}
