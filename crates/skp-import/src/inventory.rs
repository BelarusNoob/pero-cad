use crate::{Result, geometry::instance_matrix, source};
use glam::DVec3;
use serde_json::{Value, json};
use std::collections::BTreeMap;

// Сохраняем граф определений без раскрытия повторяющихся вложенных экземпляров.
// Локальный габарит до преобразования не подтверждает размер заготовки.
pub fn inventory(bytes: &[u8]) -> Result<Value> {
    let model = source::read_bounded(bytes)?;
    let mut labels = BTreeMap::new();
    for &(key, index) in &model.definition_links {
        let label = model.definitions.get(index).map(|d| d.name.chars().take(160).collect::<String>());
        labels.entry(key).and_modify(|name| *name = None).or_insert(label);
    }
    let mut components = Vec::new();
    let mut skipped = 0;
    let mut placements = Vec::new();
    let mut ranges = Vec::new();
    for (n, run) in model.geometry.iter().enumerate() {
        ranges.push((run.start,run.end));
        let mut min = DVec3::splat(f64::INFINITY);
        let mut max = DVec3::splat(f64::NEG_INFINITY);
        let mut valid = !run.mesh.vertices.is_empty();
        for &vertex in &run.mesh.vertices {
            let v = DVec3::from_array(vertex) * 1000.;
            if !v.is_finite() || v.abs().max_element() > 1e8 {
                valid = false;
                break;
            }
            min = min.min(v);
            max = max.max(v);
        }
        let name = run.def_index.and_then(|id| labels.get(&(id as u32)));
        if !valid && !run.mesh.vertices.is_empty() { skipped += 1; }
        components.push(json!({
            "index":n, "definition":run.def_index, "name":name,
            "sizeMm":valid.then(|| (max-min).to_array()),
            "minMm":valid.then(|| min.to_array()), "maxMm":valid.then(|| max.to_array()),
            "vertices":run.mesh.vertices.len(), "faces":run.mesh.faces.len(), "edges":run.mesh.edges.len(),
        }));
        for child in &run.placed {
            if placements.len() >= 32768 { return Err("Вложенность экземпляров SKP превышает предел описи."); }
            if let Some(item) = placement(Some(n), child.defref, &child.transform, child.hidden, child.material) {
                placements.push(item);
            } else { skipped += 1; }
        }
    }
    ranges.sort_unstable();
    let mut end = 0;
    for (_, stop) in &mut ranges {
        end = end.max(*stop);
        *stop = end;
    }
    for object in &model.instances {
        let n = ranges.partition_point(|range| range.0 <= object.offset);
        if n > 0 && object.offset < ranges[n-1].1 { continue; }
        if let Some(item) = placement(None, object.defref, &object.transform,
            object.hidden.unwrap_or(false), object.material.unwrap_or(0)) {
            placements.push(item);
        } else { skipped += 1; }
    }
    let materials: Vec<_> = model.materials.iter().map(|m| match m {
        skpwright::Material::Solid {name,..} | skpwright::Material::Textured {name,..} =>
            name.chars().take(160).collect::<String>(),
    }).collect();
    Ok(json!({
        "coverage":"partial", "units":"mm", "axes":"skp-z-up", "version":model.version,
        "revision":model.revision.map(|r| r.0), "diagnostics":model.diagnostics.len(),
        "skipped":skipped, "components":components, "placements":placements,
        "materialLinks":model.material_links, "materials":materials
    }))
}

fn placement(parent: Option<usize>, target:u32, raw:&[f64;13], hidden:bool, material:u16) -> Option<Value> {
    let mut matrix = instance_matrix(raw).ok()?;
    matrix.w_axis.x *= 1000.;
    matrix.w_axis.y *= 1000.;
    matrix.w_axis.z *= 1000.;
    Some(json!({"parent":parent,"target":target,"matrixColumns":matrix.to_cols_array(),
        "hidden":hidden,"material":material}))
}
