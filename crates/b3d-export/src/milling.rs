use std::collections::HashSet;

use super::{
    EPS, Face, Node, Panel, Plane, Profile, Seg, contour, cut_record, distance, input_segment,
    local_point, map_segment, mm_in_range, segment_distance, signed_area, text_value,
};
use crate::scene::Milling;

const TOOL_OVERRUN: f64 = 0.1;

pub(super) fn panel_milling(
    panel: &Panel,
    height: f64,
    thickness: f64,
    panel_profile: &Profile,
    uv_origin: [f64; 2],
) -> Result<Vec<Node>, String> {
    if panel.milling.len() > 1024 {
        return Err("panel exceeds 1024 milling operations".into());
    }
    let mut ids = HashSet::new();
    panel
        .milling
        .iter()
        .map(|milling| {
            text_value(&milling.id, "milling ID")?;
            if !ids.insert(milling.id.as_str()) {
                return Err(format!("duplicate milling ID {:?}", milling.id));
            }
            milling_cut(
                milling,
                panel.plane,
                height,
                thickness,
                panel_profile,
                uv_origin,
            )
            .map_err(|error| format!("milling {:?}: {error}", milling.id))
        })
        .collect()
}

fn milling_cut(
    milling: &Milling,
    plane: Plane,
    height: f64,
    thickness: f64,
    panel_profile: &Profile,
    uv_origin: [f64; 2],
) -> Result<Node, String> {
    text_value(&milling.name, "name")?;
    let mut path = milling_path(milling)?;
    let section = tool_section(&milling.profile, thickness)?;
    check_arc_offsets(&path, &section)?;

    let reflect = matches!(plane, Plane::Xz);
    let reverse_offset = reflect && !matches!(path.as_slice(), [Seg::Circle { .. }]);
    for segment in &mut path {
        *segment = map_segment(
            *segment,
            |uv| local_point(plane, height, uv, uv_origin),
            reflect,
        );
    }
    ensure_contact(&path, &section, panel_profile)?;
    if milling.boundary.is_some() {
        ensure_edge_open(&path, &section, reverse_offset, panel_profile, thickness)?;
    }

    // In a native Cut the section's y coordinate is measured along the panel normal
    // from the min face. On a noncircular path x points to the path's local left.
    let mut points: Vec<_> = extend_section(&section, thickness)
        .into_iter()
        .map(|[offset, depth]| {
            let offset = if reverse_offset { -offset } else { offset };
            let z = match milling.face {
                Face::Min => depth,
                Face::Max => thickness - depth,
            };
            [offset, z]
        })
        .collect();
    if signed_area(&points) < 0.0 {
        points.reverse();
    }
    let profile = polygon_segments(&points);
    Ok(cut_record(
        &milling.name,
        &format!("PERO_MILLING_V1:{}", milling.id),
        &profile,
        &path,
    ))
}

fn milling_path(milling: &Milling) -> Result<Vec<Seg>, String> {
    if !(1..=1024).contains(&milling.path.len()) {
        return Err("path must have between 1 and 1024 segments".into());
    }
    let path = milling
        .path
        .iter()
        .copied()
        .map(input_segment)
        .collect::<Result<Vec<_>, _>>()?;
    if path.len() > 1 && path.iter().any(|seg| matches!(seg, Seg::Circle { .. })) {
        return Err("a circle must be the entire path".into());
    }
    for pair in path.windows(2) {
        let (_, previous_end) = contour::ends(&pair[0]);
        let (next_start, _) = contour::ends(&pair[1]);
        if distance(previous_end, next_start) > EPS {
            return Err("path segments must join in traversal order".into());
        }
    }
    Ok(path)
}

fn tool_section(points: &[[f64; 2]], thickness: f64) -> Result<Vec<[f64; 2]>, String> {
    if !(3..=256).contains(&points.len()) {
        return Err("section requires between 3 and 256 vertices".into());
    }
    if points
        .iter()
        .any(|p| !p.iter().copied().all(mm_in_range) || p[1] < -EPS || p[1] > thickness + EPS)
    {
        return Err("section depth must stay within the panel thickness".into());
    }

    let mut points: Vec<_> = points
        .iter()
        .map(|&[offset, depth]| [offset, depth.clamp(0.0, thickness)])
        .collect();
    if points.len() > 3 && distance(points[0], points[points.len() - 1]) <= EPS {
        points.pop();
    }
    if points.iter().enumerate().any(|(i, &a)| {
        points[i + 1..]
            .iter()
            .copied()
            .any(|b| distance(a, b) <= EPS)
    }) {
        return Err("section has duplicate vertices".into());
    }
    let count = points.len();
    let simplified: Vec<_> = (0..count)
        .filter_map(|i| {
            let before = points[(i + count - 1) % count];
            let after = points[(i + 1) % count];
            let direct = Seg::Line {
                a: before,
                b: after,
            };
            (segment_distance(points[i], &direct) > EPS).then_some(points[i])
        })
        .collect();
    let outline = polygon_segments(&simplified);
    contour::validate(&outline)?;
    for (i, &point) in simplified.iter().enumerate() {
        for (j, edge) in outline.iter().enumerate() {
            if j == i || (j + 1) % outline.len() == i {
                continue;
            }
            if segment_distance(point, edge) <= EPS {
                return Err("section touches a nonadjacent edge".into());
            }
        }
    }
    Ok(simplified)
}

fn check_arc_offsets(path: &[Seg], section: &[[f64; 2]]) -> Result<(), String> {
    for segment in path {
        let (radius, sign) = match *segment {
            Seg::Line { .. } => continue,
            Seg::Circle { r, .. } => (r, 1.0),
            Seg::Arc { a, c, ccw, .. } => (distance(a, c), if ccw { 1.0 } else { -1.0 }),
        };
        if section.iter().any(|p| p[0] * sign > radius + EPS) {
            return Err("section extends beyond the center of an arc".into());
        }
    }
    Ok(())
}

fn ensure_contact(path: &[Seg], section: &[[f64; 2]], panel: &Profile) -> Result<(), String> {
    let (path_min, path_max) = contour::bounds(path).ok_or("empty path")?;
    let (panel_min, panel_max) = contour::bounds(&panel.segments).ok_or("empty panel")?;
    let offset = section.iter().map(|p| p[0].abs()).fold(0.0, f64::max);
    if (0..2).any(|i| path_max[i] + offset < panel_min[i] || path_min[i] - offset > panel_max[i]) {
        return Err("path and section are outside the panel".into());
    }
    Ok(())
}

fn ensure_edge_open(
    path: &[Seg],
    section: &[[f64; 2]],
    reflected: bool,
    panel: &Profile,
    thickness: f64,
) -> Result<(), String> {
    if section.iter().any(|p| p[1] >= thickness - EPS) {
        return Err("an edge-open groove must leave material behind it".into());
    }
    let [Seg::Line { a, b }] = path else {
        return Err("an edge-open groove needs one straight path".into());
    };
    let length = distance(*a, *b);
    let left = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    let section: Vec<_> = section
        .iter()
        .map(|[x, d]| [if reflected { -*x } else { *x }, *d])
        .collect();
    let low = section.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min);
    let high = section
        .iter()
        .map(|p| p[0])
        .fold(f64::NEG_INFINITY, f64::max);
    let shift = |p: [f64; 2], offset: f64| [p[0] + left[0] * offset, p[1] + left[1] * offset];
    let footprint = [
        shift(*a, low),
        shift(*b, low),
        shift(*b, high),
        shift(*a, high),
    ];
    let side = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| {
        (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    };
    let crosses = |p: [f64; 2], q: [f64; 2], r: [f64; 2], s: [f64; 2]| {
        side(p, q, r) * side(p, q, s) < -1e-7 && side(r, s, p) * side(r, s, q) < -1e-7
    };
    let crossed: Vec<_> = panel
        .segments
        .iter()
        .enumerate()
        .filter(|(_, edge)| {
            let mut points = contour::tessellate(edge, 0.01);
            points.push(contour::ends(edge).1);
            points.windows(2).any(|pair| {
                (0..4).any(|i| crosses(pair[0], pair[1], footprint[i], footprint[(i + 1) % 4]))
            })
        })
        .collect();
    let [(index, Seg::Line { a: start, b: end })] = crossed.as_slice() else {
        return Err("an edge-open groove must intersect exactly one straight outer edge".into());
    };
    if !panel.segment_indices[0].contains(index)
        || ((end[0] - start[0]) * left[0] + (end[1] - start[1]) * left[1]).abs() > EPS
    {
        return Err("an edge-open groove must follow the intersected outer edge".into());
    }
    let offset = (start[0] - a[0]) * left[0] + (start[1] - a[1]) * left[1];
    let has_depth = (0..section.len()).any(|index| {
        let [p, q] = [section[index], section[(index + 1) % section.len()]];
        if offset < p[0].min(q[0]) || offset > p[0].max(q[0]) {
            return false;
        }
        let x = q[0] - p[0];
        if x.abs() < EPS {
            return p[1].max(q[1]) > EPS;
        }
        p[1] + (offset - p[0]) / x * (q[1] - p[1]) > EPS
    });
    if !has_depth {
        return Err("the groove must enter the edge below the face".into());
    }
    Ok(())
}

fn extend_section(section: &[[f64; 2]], thickness: f64) -> Vec<[f64; 2]> {
    let mut points = Vec::new();
    for (i, &a) in section.iter().enumerate() {
        let b = section[(i + 1) % section.len()];
        points.push(a);
        // Preserve the requested slope at the surface. Place the tool cap outside
        // the workpiece to avoid coplanar triangles on the cut opening.
        let overrun = if a[1] <= EPS && b[1] <= EPS {
            Some(-TOOL_OVERRUN)
        } else if thickness - a[1] <= EPS && thickness - b[1] <= EPS {
            Some(thickness + TOOL_OVERRUN)
        } else {
            None
        };
        if let Some(d) = overrun {
            points.extend([[a[0], d], [b[0], d]]);
        }
    }
    points
}

fn polygon_segments(points: &[[f64; 2]]) -> Vec<Seg> {
    points
        .iter()
        .zip(points.iter().cycle().skip(1))
        .map(|(&a, &b)| Seg::Line { a, b })
        .collect()
}
