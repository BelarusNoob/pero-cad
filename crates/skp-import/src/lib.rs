mod authored_dimensions;
mod auxiliary_objects;
mod geometry;
mod gltf;
mod inventory;
mod material;
mod pbr;
mod production;
mod smoothing;
mod source;

use geometry::{
    FaceUv, LINE_LIMIT, PlacementTransform, TRIANGLE_LIMIT, Vertex, connected_faces,
    instance_matrix, standalone_edges, triangulate, y_up,
};
use glam::{DMat4, DVec3};
use gltf::{Bounds, Gltf, LINE_COLOR, LINE_MATERIAL, LINE_NAME};
use material::{Paint, protected};
use production::{OclSource, Production};
use serde::Serialize;
use serde_json::{Value, json};
use skpwright::{
    Container, Definition, DefinitionKind, GeometryRun, ImagePlacement, Instance, MeshEdge, Model,
    PlacedInstance, Side,
};
use smoothing::{CornerNormals, smooth_normals};
use source::Visibility;
use std::collections::{BTreeMap, btree_map::Entry};
use std::rc::Rc;

pub use source::INPUT_LIMIT;
pub use inventory::inventory;

#[cfg(test)]
mod inventory_tests {
    #[test]
    fn reads_component_evidence_without_promoting_it_to_machining() {
        let bytes = include_bytes!("../tests/fixtures/ocl-board-2017.skp");
        let report = super::inventory(bytes).expect("контрольный SKP");
        assert_eq!(report["coverage"], "partial");
        assert_eq!(report["units"], "mm");
        let parts = report["components"].as_array().unwrap();
        assert!(!parts.is_empty());
        assert!(parts.iter().any(|part| part["sizeMm"].as_array().is_some_and(|size|
            size.iter().any(|x| (x.as_f64().unwrap() - 400.0).abs() < 0.02))));
        assert!(report.get("holes").is_none());
        assert!(super::inventory(b"not a model").is_err());
    }
}
pub type Result<T> = std::result::Result<T, &'static str>;

const MODULE: &str = "skp-model";
const PART_LIMIT: usize = 3_000;
const MAX_PLACEMENTS: usize = 6_000;
const MAX_DEPTH: usize = 32;

pub struct Converted {
    pub glb: Vec<u8>,
    pub scene_json: Vec<u8>,
}

fn label(text: &str, fallback: &str) -> String {
    let clean: String = text
        .chars()
        .take(180)
        .map(|symbol| if symbol.is_control() { ' ' } else { symbol })
        .collect();
    if clean.trim().is_empty() {
        fallback.to_owned()
    } else {
        clean.trim().to_owned()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    id: String,
    module_id: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    group_id: Option<String>,
    name: String,
    material_id: String,
    min: [f64; 3],
    max: [f64; 3],
    role: &'static str,
    appearance_editable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    primitive: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    production: Option<Production>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    id: String,
    module_id: &'static str,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedSectionPlane {
    normal: [f64; 3],
    constant_mm: f64,
    line_color: String,
    line_width_px: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    fill_color: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupSectionPlane {
    group_id: String,
    #[serde(flatten)]
    plane: SavedSectionPlane,
}

impl SavedSectionPlane {
    fn from_run(
        model: &Model,
        run: &GeometryRun,
        transform: Option<&PlacementTransform>,
    ) -> Result<Option<Self>> {
        let Some(pid) = run.active_section else {
            return Ok(None);
        };
        let rendering = model
            .rendering
            .as_ref()
            .ok_or("В SKP не удалось прочитать настройки показа сечения.")?;
        if !rendering.section_cuts() {
            return Ok(None);
        }
        // В потоковых версиях декодер оставляет выключенную заливку по умолчанию незаданной.
        if rendering.section_fill.is_none() && model.container != Container::Stream {
            return Err("В SKP не удалось прочитать настройки заливки сечения.");
        }
        let invalid = "Не удалось прочитать активную секущую плоскость SKP.";
        let mut matches = run.sections.iter().filter(|plane| plane.pid == pid);
        let plane = matches.next().ok_or(invalid)?;
        if pid == 0 || matches.next().is_some() {
            return Err(invalid);
        }
        let [a, b, c, d] = plane.plane;
        let local = DVec3::new(a, b, c);
        let (normal, offset) = transform.map_or((local, d), |placement| {
            placement.world_plane(local, d * 25.4)
        });
        let length = normal.length();
        if !length.is_finite() || length <= f64::EPSILON {
            return Err(invalid);
        }
        let constant_mm = if transform.is_some() {
            offset / length
        } else {
            offset / length * 25.4
        };
        if !constant_mm.is_finite() {
            return Err(invalid);
        }
        let fill_color = if rendering.section_fill == Some(true) {
            if plane.hatch.is_some()
                || !model.features.material_hatch.is_empty()
                || !model.features.instance_hatch.is_empty()
                || model.features.render_hatch.is_some()
            {
                return Err("Расширенные настройки заливки сечения SKP пока не поддерживаются.");
            }
            let [red, green, blue, alpha] = rendering
                .section_fill_color
                .ok_or("В SKP не удалось прочитать цвет заливки сечения.")?;
            if alpha != 255 {
                return Err("Прозрачная заливка сечения SKP пока не поддерживается.");
            }
            Some(format!("#{red:02X}{green:02X}{blue:02X}"))
        } else {
            None
        };
        let [red, green, blue, _] = rendering.section_cut_color;
        Ok(Some(Self {
            normal: y_up(normal / length).to_array(),
            constant_mm,
            line_color: format!("#{red:02X}{green:02X}{blue:02X}"),
            line_width_px: rendering.section_cut_width,
            fill_color,
        }))
    }
}

#[derive(Clone, Copy)]
struct Placement<'a> {
    pid: u32,
    definition: u32,
    transform: &'a [f64; 13],
    material: u16,
    hidden: bool,
    layer: u16,
    group: bool,
}

impl<'a> From<&'a Instance> for Placement<'a> {
    fn from(entry: &'a Instance) -> Self {
        Self {
            pid: entry.pid,
            definition: entry.defref,
            transform: &entry.transform,
            material: entry.material.unwrap_or(0),
            hidden: entry.hidden.unwrap_or(false),
            layer: entry.layer.unwrap_or(0),
            group: entry.is_group.unwrap_or(false),
        }
    }
}

impl<'a> From<&'a PlacedInstance> for Placement<'a> {
    fn from(entry: &'a PlacedInstance) -> Self {
        Self {
            pid: entry.pid,
            definition: entry.defref,
            transform: &entry.transform,
            material: entry.material,
            hidden: entry.hidden,
            layer: entry.layer,
            group: entry.is_group,
        }
    }
}

struct Converter<'a> {
    model: &'a Model,
    definitions: BTreeMap<u32, &'a GeometryRun>,
    definition_info: BTreeMap<u32, &'a Definition>,
    instance_names: BTreeMap<u32, &'a str>,
    visible: Visibility,
    gltf: Gltf,
    parts: Vec<Part>,
    groups: Vec<Group>,
    group_section_planes: Vec<GroupSectionPlane>,
    paints: BTreeMap<u16, Paint<'a>>,
    production: OclSource,
    normals: BTreeMap<Option<usize>, Rc<CornerNormals>>,
    detached_edges: BTreeMap<Option<usize>, Rc<Vec<&'a MeshEdge>>>,
    bounds: Bounds,
    placements: usize,
    triangles: usize,
    surface_parts: usize,
    line_segments: usize,
    contour_checks: usize,
    dimension_locations: Vec<authored_dimensions::Occurrence<'a>>,
}

fn paint<'a, 'b>(
    model: &'a Model,
    paints: &'b mut BTreeMap<u16, Paint<'a>>,
    slot: u16,
) -> Result<&'b Paint<'a>> {
    Ok(match paints.entry(slot) {
        Entry::Occupied(paint) => paint.into_mut(),
        Entry::Vacant(entry) => entry.insert(Paint::from_model(model, slot)?),
    })
}

fn material_slot(raw: Option<u16>, inherited: u16) -> u16 {
    raw.filter(|slot| *slot != 0).unwrap_or(inherited)
}

impl<'a> Converter<'a> {
    fn new(model: &'a Model) -> Result<Self> {
        let mut definitions = BTreeMap::new();
        for run in &model.geometry {
            if let Some(index) = run.def_index {
                let index =
                    u32::try_from(index).map_err(|_| "Некорректный номер определения SKP.")?;
                if definitions.insert(index, run).is_some() {
                    return Err("В SKP повторяется определение компонента.");
                }
            }
        }
        let definition_info = model
            .definition_links
            .iter()
            .map(|&(key, index)| {
                let definition = model
                    .definitions
                    .get(index)
                    .ok_or("Недопустимая ссылка на определение SKP.")?;
                Ok((key, definition))
            })
            .collect::<Result<_>>()?;
        let instance_names = model
            .instances
            .iter()
            .filter(|instance| instance.pid != 0)
            .filter_map(|instance| instance.name.as_deref().map(|name| (instance.pid, name)))
            .collect();
        Ok(Self {
            model,
            definitions,
            definition_info,
            instance_names,
            visible: Visibility::from_model(model)?,
            gltf: Gltf::default(),
            parts: Vec::new(),
            groups: Vec::new(),
            group_section_planes: Vec::new(),
            paints: BTreeMap::new(),
            production: OclSource::new(model),
            normals: BTreeMap::new(),
            detached_edges: BTreeMap::new(),
            bounds: Bounds::empty(),
            placements: 0,
            triangles: 0,
            surface_parts: 0,
            line_segments: 0,
            contour_checks: 16_000_000,
            dimension_locations: Vec::new(),
        })
    }

    fn placed(
        &mut self,
        placement: Placement<'a>,
        parent: DMat4,
        inherited: u16,
        parent_id: Option<&str>,
        stack: &mut Vec<u32>,
        path: &mut Vec<u32>,
    ) -> Result<Option<usize>> {
        self.placements += 1;
        if self.placements > MAX_PLACEMENTS || stack.len() >= MAX_DEPTH {
            return Err("Слишком много вложенных экземпляров SKP.");
        }
        if !self
            .visible
            .visible(placement.hidden, placement.pid, placement.layer)?
        {
            return Ok(None);
        }
        if stack.contains(&placement.definition) {
            return Err("Вложенные компоненты SKP образуют цикл.");
        }
        let run = *self
            .definitions
            .get(&placement.definition)
            .ok_or("В SKP не удалось раскрыть экземпляр компонента.")?;
        let id = format!("skp-group-{}-{}", self.placements, placement.pid);
        let fallback = if placement.group {
            "Группа SketchUp"
        } else {
            "Компонент SketchUp"
        };
        let name = label(
            self.instance_names
                .get(&placement.pid)
                .copied()
                .filter(|name| !name.trim().is_empty())
                .or_else(|| {
                    self.definition_info
                        .get(&placement.definition)
                        .map(|definition| definition.name.as_str())
                })
                .unwrap_or(""),
            fallback,
        );
        let transform = PlacementTransform::new(parent * instance_matrix(placement.transform)?)?;
        path.push(placement.pid);
        self.locate_dimensions(Some(run), &transform.matrix, path);
        let slot = if placement.material == 0 {
            inherited
        } else {
            placement.material
        };
        let mut children = self.run_parts(run, &transform, slot, Some(&id), &name)?;
        stack.push(placement.definition);
        for child in &run.placed {
            if let Some(node) =
                self.placed(child.into(), transform.matrix, slot, Some(&id), stack, path)?
            {
                children.push(node);
            }
        }
        stack.pop();
        path.pop();
        if children.is_empty() {
            return Ok(None);
        }
        if let Some(plane) = SavedSectionPlane::from_run(self.model, run, Some(&transform))? {
            self.group_section_planes.push(GroupSectionPlane {
                group_id: id.clone(),
                plane,
            });
        }
        self.groups.push(Group {
            id: id.clone(),
            module_id: MODULE,
            name: name.clone(),
            parent_id: parent_id.map(str::to_owned),
        });
        Ok(Some(self.gltf.group(
            &name,
            children,
            json!({ "moduleId": MODULE, "groupId": id }),
        )))
    }

    fn placed_image(
        &mut self,
        image: &ImagePlacement,
        parent: &PlacementTransform,
        group: Option<&str>,
    ) -> Result<Option<usize>> {
        self.placements += 1;
        if self.placements > MAX_PLACEMENTS {
            return Err("Слишком много размещений SKP.");
        }
        if !self.visible.visible(image.hidden, image.pid, image.layer)? {
            return Ok(None);
        }
        if self.parts.len() == PART_LIMIT {
            return Err("В обзоре поддерживается до 3000 деталей SKP.");
        }
        let invalid = "Не удалось прочитать геометрию вставленного изображения SKP.";
        let definition = self
            .definition_info
            .get(&image.defref)
            .filter(|definition| definition.kind == DefinitionKind::Image)
            .ok_or(invalid)?;
        let run = *self.definitions.get(&image.defref).ok_or(invalid)?;
        let [face] = run.mesh.faces.as_slice() else {
            return Err(invalid);
        };
        if face.outer.len() != 4
            || !face.holes.is_empty()
            || !run.placed.is_empty()
            || !run.images.is_empty()
            || run.active_section.is_some()
        {
            return Err(invalid);
        }
        for material in [face.front_material, face.back_material] {
            let slot = material.ok_or(invalid)?;
            if paint(self.model, &mut self.paints, slot)?.texture.is_none() {
                return Err("В SKP отсутствует текстура вставленного изображения.");
            }
        }
        let name = label(&definition.name, "Рисунок SketchUp");
        let transform =
            PlacementTransform::new(parent.matrix * instance_matrix(&image.transform)?)?;
        self.part(
            &run.mesh,
            &CornerNormals::default(),
            &[0],
            &transform,
            0,
            group,
            &name,
            Some(image.pid),
        )
        .map(Some)
    }

    fn run_parts(
        &mut self,
        run: &'a GeometryRun,
        transform: &PlacementTransform,
        inherited: u16,
        group: Option<&str>,
        name: &str,
    ) -> Result<Vec<usize>> {
        if run.topology.images_placed > run.images.len() {
            return Err("Не удалось прочитать все вставленные изображения SKP.");
        }
        if run.mesh.faces.len() > TRIANGLE_LIMIT - self.triangles {
            return Err("Слишком много граней SKP для просмотра.");
        }
        let mut visible_faces = Vec::new();
        for (index, face) in run.mesh.faces.iter().enumerate() {
            if self.visible.visible(face.hidden, face.pid, face.layer)? {
                visible_faces.push(index);
            }
        }
        let components = connected_faces(&run.mesh, &visible_faces);
        if self.parts.len() + components.len() > PART_LIMIT {
            return Err("В обзоре поддерживается до 3000 деталей SKP.");
        }
        // Локальные нормали определения одинаковы для всех его экземпляров.
        let normals = match self.normals.entry(run.def_index) {
            Entry::Occupied(existing) => Rc::clone(existing.get()),
            Entry::Vacant(slot) => {
                Rc::clone(slot.insert(Rc::new(smooth_normals(&run.mesh, &visible_faces)?)))
            }
        };
        let mut nodes = Vec::with_capacity(components.len());
        for (index, component) in components.iter().enumerate() {
            let label = if components.len() == 1 {
                name.to_owned()
            } else {
                format!("{name} · деталь {}", index + 1)
            };
            nodes.push(self.part(
                &run.mesh, &normals, component, transform, inherited, group, &label, None,
            )?);
        }
        if components.len() == 1
            && visible_faces.len() == run.mesh.faces.len()
            && let Some((sheet, production)) = self.production.panel(run, transform, inherited)
            && let Some(part) = self.parts.last_mut()
            && self
                .paints
                .get(&sheet)
                .is_some_and(|paint| paint.id == part.material_id)
        {
            part.production = Some(production);
        }
        let edges = match self.detached_edges.entry(run.def_index) {
            Entry::Occupied(existing) => Rc::clone(existing.get()),
            Entry::Vacant(slot) => {
                Rc::clone(slot.insert(Rc::new(standalone_edges(&run.mesh, &self.visible)?)))
            }
        };
        if !edges.is_empty() {
            nodes.push(self.line_part(&run.mesh, &edges, transform, group, name)?);
        }
        for image in &run.images {
            if let Some(node) = self.placed_image(image, transform, group)? {
                nodes.push(node);
            }
        }
        Ok(nodes)
    }

    fn line_part(
        &mut self,
        mesh: &skpwright::Mesh,
        edges: &[&MeshEdge],
        transform: &PlacementTransform,
        group: Option<&str>,
        name: &str,
    ) -> Result<usize> {
        if self.parts.len() == PART_LIMIT {
            return Err("В обзоре поддерживается до 3000 деталей SKP.");
        }
        self.line_segments += edges.len();
        if self.line_segments > LINE_LIMIT {
            return Err("В обзоре поддерживается до 120 000 самостоятельных рёбер SKP.");
        }
        let mut positions = Vec::with_capacity(edges.len() * 2);
        for edge in edges {
            positions.extend(transform.segment(mesh, edge)?);
        }
        let (primitive, bounds) = self.gltf.lines(&positions)?;
        let id = format!("skp-line-{}-{}", self.placements, edges[0].pid);
        let name = label(&format!("{name} · линии"), LINE_NAME);
        let mut extras = json!({ "partId": id, "moduleId": MODULE, "materialId": LINE_MATERIAL });
        if let Some(group) = group {
            extras["groupId"] = json!(group);
        }
        let node = self.gltf.part(&name, vec![primitive], extras);
        let (min, max) = bounds.mm();
        self.parts.push(Part {
            id,
            module_id: MODULE,
            group_id: group.map(str::to_owned),
            name,
            material_id: LINE_MATERIAL.to_owned(),
            min,
            max,
            role: "component",
            appearance_editable: false,
            primitive: Some("lines"),
            production: None,
        });
        self.bounds.include(bounds);
        Ok(node)
    }

    fn part(
        &mut self,
        mesh: &skpwright::Mesh,
        normals: &CornerNormals,
        faces: &[usize],
        transform: &PlacementTransform,
        inherited: u16,
        group: Option<&str>,
        name: &str,
        image_pid: Option<u32>,
    ) -> Result<usize> {
        let first = &mesh.faces[faces[0]];
        let first_slot = material_slot(first.front_material, inherited);
        let first_paint = paint(self.model, &mut self.paints, first_slot)?;
        let double_sided = first_paint.texture.is_none()
            && first_paint.pbr_maps.is_none()
            && faces.iter().all(|&index| {
                let face = &mesh.faces[index];
                material_slot(face.front_material, inherited) == first_slot
                    && material_slot(face.back_material, inherited) == first_slot
            });
        // Разные материалы двух сторон остаются отдельными примитивами.
        // У однородной нетекстурированной поверхности одна сетка на обе стороны.
        let mut batches = BTreeMap::<(bool, u16), Vec<Vertex>>::new();
        let mut outside_area = BTreeMap::<u16, f64>::new();
        let inserted_image = image_pid.is_some();
        for &index in faces {
            let face = &mesh.faces[index];
            let shape = triangulate(mesh, face, &mut self.contour_checks)?;
            let front = material_slot(face.front_material, inherited);
            let back = material_slot(face.back_material, inherited);
            let sides = [(false, front), (true, back)];
            for &(back, slot) in &sides[..if double_sided { 1 } else { 2 }] {
                self.triangles += shape.triangle_count();
                if self.triangles > TRIANGLE_LIMIT {
                    return Err("Готовая модель SKP превышает предел в 800 000 треугольников.");
                }
                let paint = paint(self.model, &mut self.paints, slot)?;
                let side = if back { Side::Back } else { Side::Front };
                let uv = FaceUv::new(face, side, paint.applied_size, inserted_image)?;
                let output = batches.entry((back, slot)).or_default();
                let area =
                    shape.append_vertices(output, transform, back, &uv, normals.get(&index))?;
                if !back {
                    *outside_area.entry(slot).or_default() += area;
                }
            }
        }
        let primary = outside_area
            .into_iter()
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .ok_or("У детали SKP нет видимых граней.")?
            .0;
        let vertices = batches
            .remove(&(false, primary))
            .ok_or("У детали SKP нет основной поверхности.")?;
        let primary_paint = self
            .paints
            .get(&primary)
            .ok_or("Не найден основной материал SKP.")?;
        let (surface, mut bounds) =
            self.gltf
                .primitive(&vertices, primary_paint, double_sided, inserted_image)?;
        let mut primitives = vec![surface];
        for ((_, slot), vertices) in batches {
            let paint = &self.paints[&slot];
            let (primitive, region) =
                self.gltf
                    .primitive(&vertices, paint, double_sided, inserted_image)?;
            bounds.include(region);
            primitives.push(primitive);
        }
        self.surface_parts += 1;
        let id = match image_pid {
            Some(pid) => format!("skp-image-{}-{pid}", self.placements),
            None => format!("skp-part-{}-{}", self.surface_parts, first.pid),
        };
        let (min, max) = bounds.mm();
        let name = label(name, "Деталь SketchUp");
        let editable = !inserted_image && primary_paint.editable && !protected(&name);
        let mut extras =
            json!({ "partId": id, "moduleId": MODULE, "materialId": primary_paint.id });
        if let Some(group) = group {
            extras["groupId"] = json!(group);
        }
        let node = self.gltf.part(&name, primitives, extras);
        self.parts.push(Part {
            id,
            module_id: MODULE,
            group_id: group.map(str::to_owned),
            name,
            material_id: primary_paint.id.clone(),
            min,
            max,
            role: "component",
            appearance_editable: editable,
            primitive: None,
            production: None,
        });
        self.bounds.include(bounds);
        Ok(node)
    }

    fn locate_dimensions(&mut self, run: Option<&'a GeometryRun>, world: &DMat4, path: &[u32]) {
        if !self.model.dimensions.is_empty() || !self.model.radial_dimensions.is_empty() {
            self.dimension_locations
                .push(authored_dimensions::Occurrence {
                    run,
                    world: *world,
                    path: path.to_vec(),
                    ordinal: self.placements,
                });
        }
    }

    fn render_root(
        &mut self,
        title: &str,
        root: Option<&'a GeometryRun>,
    ) -> Result<(Option<usize>, Option<SavedSectionPlane>)> {
        self.locate_dimensions(root, &DMat4::IDENTITY, &[]);
        let (mut children, section_plane) = if let Some(root) = root {
            let section_plane = SavedSectionPlane::from_run(self.model, root, None)?;
            let nodes = self.run_parts(
                root,
                &PlacementTransform::new(DMat4::IDENTITY)?,
                0,
                None,
                "Модель SketchUp",
            )?;
            (nodes, section_plane)
        } else {
            (Vec::new(), None)
        };
        let mut ranges: Vec<_> = self
            .model
            .geometry
            .iter()
            .map(|run| (run.start, run.end))
            .collect();
        ranges.sort_unstable();
        let mut merged = Vec::<(usize, usize)>::new();
        for (start, end) in ranges {
            if let Some(last) = merged.last_mut().filter(|last| start <= last.1) {
                last.1 = last.1.max(end);
            } else {
                merged.push((start, end));
            }
        }
        // В Model::instances есть и размещения внутри определений.
        for instance in &self.model.instances {
            let range = merged.partition_point(|range| range.0 <= instance.offset);
            if range > 0 && instance.offset < merged[range - 1].1 {
                continue;
            }
            if let Some(node) = self.placed(
                instance.into(),
                DMat4::IDENTITY,
                0,
                None,
                &mut Vec::new(),
                &mut Vec::new(),
            )? {
                children.push(node);
            }
        }
        let node = (!self.parts.is_empty()).then(|| {
            self.gltf
                .group(title, children, json!({ "moduleId": MODULE }))
        });
        Ok((node, section_plane))
    }
}

pub fn convert(bytes: &[u8], title: &str) -> Result<Converted> {
    let model = source::decode(bytes)?;
    let mut converter = Converter::new(&model)?;
    let title = label(title, "Модель SketchUp");
    let root_run = model.geometry.iter().find(|run| run.def_index.is_none());
    let (root, section_plane) = converter.render_root(&title, root_run)?;
    let auxiliary = auxiliary_objects::collect(&model, root_run, &converter.visible)?;
    let (min, max) = if root.is_some() {
        converter.bounds.mm()
    } else {
        auxiliary_objects::bounds_mm(&auxiliary)
            .ok_or("В файле SKP нет видимых граней или самостоятельных рёбер.")?
    };
    let mut material_list: Vec<Value> = converter.paints.values().map(|paint| {
        let [red, green, blue] = paint.color;
        json!({ "id": paint.id, "name": paint.name, "kind": if paint.editable { "board" } else { "component" },
            "color": format!("#{red:02X}{green:02X}{blue:02X}"), "thickness": 0, "unit": if paint.editable { "м²" } else { "шт" } })
    }).collect();
    if converter.line_segments > 0 {
        let [red, green, blue] = LINE_COLOR;
        material_list.push(
            json!({ "id": LINE_MATERIAL, "name": LINE_NAME, "kind": "component",
            "color": format!("#{red:02X}{green:02X}{blue:02X}"), "thickness": 0, "unit": "шт" }),
        );
    }
    let dimensions =
        authored_dimensions::project(&model, &converter.visible, &converter.dimension_locations);
    let mut scene = json!({ "units": "mm", "name": title, "modules": [{ "id": MODULE, "name": title }],
        "materials": material_list, "panels": [], "groups": converter.groups,
        "previewParts": converter.parts, "bounds": { "min": min, "max": max } });
    if !auxiliary.is_empty() {
        scene["auxiliaryObjects"] = json!(auxiliary);
    }
    if !dimensions.is_empty() {
        scene["authoredDimensions"] = json!(dimensions);
    }
    if let Some(section_plane) = section_plane {
        scene["sectionPlane"] = json!(section_plane);
    }
    if !converter.group_section_planes.is_empty() {
        scene["groupSectionPlanes"] = json!(converter.group_section_planes);
    }
    let scene_json =
        serde_json::to_vec(&scene).map_err(|_| "Не удалось записать метаданные SKP.")?;
    let glb = match root {
        Some(root) => converter.gltf.finish(&title, root)?,
        None => Gltf::empty_scene()?,
    };
    Ok(Converted { glb, scene_json })
}
