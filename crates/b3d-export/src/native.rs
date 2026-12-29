#[path = "milling.rs"]
mod milling;

use std::collections::{HashMap, HashSet};
use std::f64::consts::{FRAC_1_SQRT_2, FRAC_PI_2, PI};

use crate::b3d::{File, Node, Value};
use crate::contour::{self, Seg};
use crate::scene::{
    Bend, Edge, Face, Hole, Material, Panel, Plane, Scene, Segment, SketchView, Solid,
    SolidGeometry, Units,
};

const EPS: f64 = 1e-6;
const NATIVE_MODULE: i32 = 4001;
const NATIVE_ASSEMBLY: i32 = 1005;
const NATIVE_PANEL: i32 = 4002;
const NATIVE_REVOLUTION: i32 = 2001;
const NATIVE_EXTRUSION: i32 = 2004;
const IDENTITY: [f64; 4] = [0.0, 0.0, 0.0, 1.0];
const MAX_MM: f64 = 1_000_000.0;

pub fn build(scene: &Scene) -> Result<File, String> {
    let Units::Millimetres = scene.units;
    text_value(&scene.name, "scene name")?;
    if let Some(view) = &scene.sketch_view {
        if !scene.explicit_group_frames {
            return Err("sketchView requires explicitGroupFrames".into());
        }
        if !(-PI..=PI).contains(&view.azimuth)
            || !(-FRAC_PI_2..=FRAC_PI_2).contains(&view.elevation)
        {
            return Err("sketchView angles out of range".into());
        }
    }
    if scene.panels.is_empty() && scene.solids.is_empty() {
        return Err("the scene must contain at least one panel or solid".into());
    }

    let materials = index_materials(&scene.materials)?;
    let owners = Owners::new(scene)?;
    let mut children = vec![Vec::new(); scene.modules.len() + scene.groups.len()];

    let mut object_ids = HashSet::new();
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    let mut include = |lo: [f64; 3], hi: [f64; 3]| {
        for axis in 0..3 {
            min[axis] = min[axis].min(lo[axis]);
            max[axis] = max[axis].max(hi[axis]);
        }
    };
    let mut next_id = 100;
    for (position, panel) in scene.panels.iter().enumerate() {
        text_value(&panel.id, "panel ID")?;
        if !object_ids.insert(panel.id.as_str()) {
            return Err(format!("duplicate panel ID {:?}", panel.id));
        }
        let (owner, offset) = owners
            .lookup(&panel.module_id, panel.group_id.as_deref())
            .map_err(|error| format!("panel {:?}: {error}", panel.id))?;
        next_id += 1;
        let object = panel_node(panel, &materials, position + 1, next_id, offset)
            .map_err(|error| format!("panel {:?}: {error}", panel.id))?;
        children[owner].push(object);
        include(panel.min, panel.max);
    }
    for solid in &scene.solids {
        text_value(&solid.id, "solid ID")?;
        if !object_ids.insert(solid.id.as_str()) {
            return Err(format!("duplicate object ID {:?}", solid.id));
        }
        let (owner, offset) = owners
            .lookup(&solid.module_id, solid.group_id.as_deref())
            .map_err(|error| format!("solid {:?}: {error}", solid.id))?;
        next_id += 1;
        let object = solid_node(solid, &materials, next_id, offset)
            .map_err(|error| format!("solid {:?}: {error}", solid.id))?;
        children[owner].push(object);
        include(solid.min, solid.max);
    }

    // Build child groups before their owners, while retaining a fixed ID per group.
    let animated_modules: HashSet<_> = scene
        .groups
        .iter()
        .filter(|group| group.linear_motion.is_some() || group.rotation_motion.is_some())
        .map(|group| group.module_id.as_str())
        .collect();
    let mut by_depth: Vec<_> = (0..scene.groups.len()).collect();
    by_depth.sort_by_key(|&i| std::cmp::Reverse(owners.ownership[i].depth));
    for group_index in by_depth {
        let group = &scene.groups[group_index];
        let ownership = &owners.ownership[group_index];
        let group_children = std::mem::take(&mut children[scene.modules.len() + group_index]);
        let mut entries = vec![("PERO_GROUP_ID", group.id.as_str())];
        entries.extend(
            group
                .properties
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        );
        let id = next_id + group_index as i32 + 1;
        let animation = group_animation(group, ownership.offset, group_children.is_empty())
            .map_err(|why| format!("group {:?}: {why}", group.id))?;
        let object = list_node(
            id,
            &group.name,
            group.translation,
            scene.explicit_group_frames,
            &entries,
            group_children,
            match animation {
                Some(node) => ListKind::Moving(node),
                None if animated_modules.contains(group.module_id.as_str()) => ListKind::Assembly,
                None => ListKind::Module,
            },
        );
        children[ownership.parent].push(object);
    }
    next_id += scene.groups.len() as i32;

    let objects = scene
        .modules
        .iter()
        .zip(children)
        .map(|(module, panels)| {
            next_id += 1;
            list_node(
                next_id,
                &module.name,
                [0.0; 3],
                scene.explicit_group_frames,
                &[("PERO_MODULE_ID", &module.id)],
                panels,
                if animated_modules.contains(module.id.as_str()) {
                    ListKind::Assembly
                } else {
                    ListKind::Module
                },
            )
        })
        .collect();

    let header = obj(
        "Header",
        vec![
            number("Version", 13),
            leaf("Thumbnail", Value::Blob(blank_preview())),
            obj(
                "Article",
                vec![
                    string("Name", &scene.name),
                    number("ID", 5),
                    real("LDistance", 0.0),
                    real("LDistance.Min", 0.0),
                    real("LDistance.Max", 0.0),
                    flag("Furniture", true),
                    number("FileType", 1),
                    obj("ExtraInfo", vec![]),
                    obj("RotationList", vec![]),
                ],
            ),
        ],
    );
    let document = obj(
        "Document",
        vec![
            number("VersionMajor", 10),
            number("VersionMinor", 13),
            obj("Estimate", vec![]),
            obj("FurnList", vec![]),
            obj("Model", objects),
            obj("ModelParams", vec![string("Name", "Model")]),
            camera(min, max, scene.sketch_view.as_ref()),
        ],
    );

    Ok(File {
        sections: vec![header, document],
    })
}

struct Owners<'a> {
    scene: &'a Scene,
    modules: HashMap<&'a str, usize>,
    groups: HashMap<&'a str, usize>,
    ownership: Vec<GroupOwnership>,
}

struct GroupOwnership {
    parent: usize,
    offset: [f64; 3],
    depth: usize,
}

impl<'a> Owners<'a> {
    fn new(scene: &'a Scene) -> Result<Self, String> {
        let mut modules = HashMap::new();
        for (i, module) in scene.modules.iter().enumerate() {
            text_value(&module.id, "module ID")?;
            text_value(&module.name, "module name")?;
            if modules.insert(module.id.as_str(), i).is_some() {
                return Err(format!("duplicate module ID {:?}", module.id));
            }
        }
        let mut groups = HashMap::new();
        for (i, group) in scene.groups.iter().enumerate() {
            text_value(&group.id, "group ID")?;
            text_value(&group.name, "group name")?;
            if !group.translation.into_iter().all(mm_in_range) {
                return Err(format!("group {:?}: invalid translation", group.id));
            }
            if groups.insert(group.id.as_str(), i).is_some() {
                return Err(format!("duplicate group ID {:?}", group.id));
            }
            for (key, value) in &group.properties {
                text_value(key, "group property name")?;
                text_value(value, "group property value")?;
                if key == "PERO_GROUP_ID" {
                    return Err("PERO_GROUP_ID is a managed property".into());
                }
            }
        }
        let mut owners = Self {
            scene,
            modules,
            groups,
            ownership: Vec::new(),
        };
        let mut ancestors = Vec::new();
        for group in &scene.groups {
            ancestors.push(owners.owner_index(&group.module_id, group.parent_id.as_deref())?);
        }
        for (index, &parent) in ancestors.iter().enumerate() {
            let module_count = scene.modules.len();
            let mut cursor = index + module_count;
            let mut offset = [0.0; 3];
            let mut depth = 0;
            while let Some(group_index) = cursor.checked_sub(module_count) {
                depth += 1;
                if depth > 32 {
                    return Err(format!(
                        "group {:?}: cyclic or too deeply nested",
                        scene.groups[index].id
                    ));
                }
                let group = &scene.groups[group_index];
                offset = [0, 1, 2].map(|axis| offset[axis] + group.translation[axis]);
                cursor = ancestors[group_index];
            }
            if !offset.into_iter().all(mm_in_range) {
                return Err(format!(
                    "group {:?}: invalid world translation",
                    scene.groups[index].id
                ));
            }
            owners.ownership.push(GroupOwnership {
                parent,
                offset,
                depth,
            });
        }
        Ok(owners)
    }

    fn owner_index(&self, module_id: &str, group_id: Option<&str>) -> Result<usize, String> {
        let module_index = *self
            .modules
            .get(module_id)
            .ok_or_else(|| format!("unknown module {module_id:?}"))?;
        let Some(id) = group_id else {
            return Ok(module_index);
        };
        let group_index = *self
            .groups
            .get(id)
            .ok_or_else(|| format!("unknown group {id:?}"))?;
        if self.scene.groups[group_index].module_id != module_id {
            return Err(format!("group {id:?} must belong to module {module_id:?}"));
        }
        Ok(self.scene.modules.len() + group_index)
    }

    fn lookup(&self, module_id: &str, group_id: Option<&str>) -> Result<(usize, [f64; 3]), String> {
        let index = self.owner_index(module_id, group_id)?;
        let offset = match index.checked_sub(self.scene.modules.len()) {
            Some(i) => self.ownership[i].offset,
            None => [0.0; 3],
        };
        Ok((index, offset))
    }
}

fn group_animation(
    group: &crate::scene::Group,
    offset: [f64; 3],
    empty: bool,
) -> Result<Option<Node>, &'static str> {
    let (origin, vector, limit) = match (&group.linear_motion, &group.rotation_motion) {
        (None, None) => return Ok(None),
        (Some(_), Some(_)) => return Err("cannot combine linear and rotational motion"),
        (Some(m), None) => (m.origin, m.delta, None),
        (None, Some(m)) => {
            // Границы поворота совпадают с импортом веб-модели.
            if !(0.1..=360.0).contains(&m.angle_degrees.abs()) {
                return Err("invalid rotation angle");
            }
            if m.axis[0].hypot(m.axis[1]).hypot(m.axis[2]) < 1e-8
                || !(0..3).all(|i| mm_in_range(m.origin[i] + m.axis[i]))
            {
                return Err("invalid rotation axis");
            }
            (m.origin, m.axis, Some(m.angle_degrees))
        }
    };
    if empty {
        return Err("empty moving group");
    }

    // В B3D обе точки оси локальны. Смещение всех предков вычитается только
    // из начала оси. Направление вращения или ход ящика уже заданы вектором.
    let a = relative(origin, offset);
    let b = [0, 1, 2].map(|i| a[i] + vector[i]);
    if ![origin, vector, a, b]
        .into_iter()
        .flatten()
        .all(mm_in_range)
        || a == b
    {
        return Err("invalid axis or zero travel");
    }
    let point =
        |name, [x, y, z]: [f64; 3]| obj(name, vec![real("x", x), real("y", y), real("z", z)]);
    let mut fields = vec![
        number("AnimType", if limit.is_some() { 1 } else { 2 }),
        point("AxisStart", a),
        point("AxisEnd", b),
    ];
    if let Some(angle) = limit {
        fields.push(real("Limit", angle));
    }
    Ok(Some(obj("Anim", fields)))
}

enum ListKind {
    Module,
    Assembly,
    Moving(Node),
}

fn list_node(
    id: i32,
    name: &str,
    translation: [f64; 3],
    explicit_frame: bool,
    metadata: &[(&str, &str)],
    children: Vec<Node>,
    kind: ListKind,
) -> Node {
    let assembly = !matches!(kind, ListKind::Module);
    let mut fields = vec![
        number(
            "Type",
            if assembly {
                NATIVE_ASSEMBLY
            } else {
                NATIVE_MODULE
            },
        ),
        string("Name", name),
        number("ID", id),
    ];
    if explicit_frame || assembly || translation != [0.0; 3] {
        fields.push(trans(translation, IDENTITY));
    }
    fields.push(user_params(metadata));
    if let ListKind::Moving(animation) = kind {
        fields.push(animation);
    }
    if assembly {
        fields.push(real("JointLength", 0.0));
    }
    fields.push(obj("Objs", children));
    obj("Obj", fields)
}

fn index_materials(materials: &[Material]) -> Result<HashMap<&str, &Material>, String> {
    let mut indexed = HashMap::new();
    for material in materials {
        text_value(&material.id, "material ID")?;
        text_value(&material.name, "material name")?;
        if let Some(product) = &material.product {
            text_value(&product.manufacturer, "material manufacturer")?;
            text_value(&product.article, "material article")?;
            text_value(&product.decor, "material decor")?;
            if let Some(collection) = &product.collection {
                text_value(collection, "material collection")?;
            }
            if let Some(source) = &product.source {
                text_value(source, "material source")?;
            }
        }
        if !material
            .color
            .strip_prefix('#')
            .is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
        {
            return Err(format!("material {:?}: color must be #RRGGBB", material.id));
        }
        if let Some(id) = &material.base_material_id {
            text_value(id, "base material ID")?;
        }
        if let Some(id) = &material.source_material_id {
            checked_source_id(id)?;
        }
        if let Some(texture) = &material.texture {
            let mut image = texture.image.bytes();
            let valid_image = texture.image.len() <= 64
                && image
                    .next()
                    .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                && image.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
            if !valid_image
                || texture
                    .scale_mm
                    .is_some_and(|scale| !scale.is_finite() || scale <= 0.0)
                || texture
                    .scale_mm_y
                    .is_some_and(|scale| !scale.is_finite() || scale <= 0.0)
            {
                return Err(format!(
                    "material {:?}: invalid texture metadata",
                    material.id
                ));
            }
        }
        if indexed.insert(material.id.as_str(), material).is_some() {
            return Err(format!("duplicate material ID {:?}", material.id));
        }
    }
    Ok(indexed)
}

fn panel_node(
    panel: &Panel,
    materials: &HashMap<&str, &Material>,
    position: usize,
    id: i32,
    offset: [f64; 3],
) -> Result<Node, String> {
    text_value(&panel.name, "name")?;
    let material = material_by_id(materials, &panel.material_id)?;
    let size = bound_dimensions(panel.min, panel.max)?;
    let geometry = match (&panel.bend, &panel.frame) {
        (Some(bend), None) => bent_geometry(panel, bend, size[1])?,
        (None, Some(frame)) if matches!(panel.plane, Plane::Xy) => {
            if ![frame.width, frame.height, frame.thickness]
                .into_iter()
                .all(positive_mm)
            {
                return Err("an oriented panel requires positive dimensions".into());
            }
            PanelGeometry {
                width: frame.width,
                height: frame.height,
                thickness: frame.thickness,
                origin: frame.origin,
                rotation: check_frame(frame.origin, frame.rotation)?,
                bend: None,
            }
        }
        (None, None) => flat_geometry(panel, size),
        _ => return Err("an oriented panel requires plane xy without a bend".into()),
    };
    let PanelGeometry {
        width,
        height,
        thickness,
        origin,
        rotation,
        bend,
    } = geometry;
    // The editable milling geometry is equivalent in a centered frame, with
    // coordinates closer to zero for the native face triangulator. A bent
    // panel's developed origin is tied to its bend path and stays fixed.
    let uv_origin = if bend.is_none() && !panel.milling.is_empty() {
        [width / 2.0, height / 2.0]
    } else {
        [0.0; 2]
    };
    let origin = if uv_origin == [0.0; 2] {
        origin
    } else {
        let [u, v, _] = frame_axes(rotation);
        [0, 1, 2].map(|i| origin[i] + u[i] * uv_origin[0] + v[i] * uv_origin[1])
    };
    let profile = profile(panel, width, height, uv_origin)?;
    if panel.frame.is_some() {
        let (lo, hi) = extrusion_bounds(&profile.segments, thickness, origin, rotation);
        check_world_bounds(panel.min, panel.max, lo, hi)?;
    }
    let position = match &panel.source_part_number {
        Some(value) => checked_position(value)?.to_owned(),
        None => position.to_string(),
    };
    let mut origin_props = Vec::new();
    if let Some(source) = &panel.source_part_id {
        origin_props.push(("PERO_ORIGIN_PART_ID", checked_source_id(source)?));
    }
    let mut properties = vec![
        number("Type", NATIVE_PANEL),
        string("Name", &panel.name),
        string("ArtPos", &position),
        number("ID", id),
        trans(relative(origin, offset), rotation),
        material_params(("PERO_PANEL_ID", &panel.id), material, &origin_props),
        string("Mat", &cad_material_name(material)),
        real("Thick", thickness),
    ];
    if bend.is_some() {
        // In 10.13, presence of Bent encodes a bent panel and false selects direction 0.
        properties.push(flag("Bent", false));
    }
    properties.push(leaf(
        "Contour",
        Value::Blob(contour_blob(&profile.segments)),
    ));
    if let Some(bend) = bend {
        properties.extend([
            leaf("BentContour", Value::Blob(contour_blob(&bend))),
            real("InterlayerThickness", 0.0),
        ]);
    }

    if !panel.edges.is_empty() {
        let mut used = HashSet::new();
        let butts = panel
            .edges
            .iter()
            .map(|edge| {
                let elem = profile.segment_index(edge)?;
                if !used.insert(elem) {
                    return Err(format!(
                        "multiple edge bands on segment {}:{}",
                        edge.contour_index, edge.segment_index
                    ));
                }
                edge_node(edge, elem, material_by_id(materials, &edge.material_id)?)
            })
            .collect::<Result<Vec<_>, _>>()?;
        properties.push(obj("Butts", butts));
    }
    if !panel.holes.is_empty() || !panel.milling.is_empty() {
        // Apply broad profile cuts before bores subdivide the native face.
        let mut cuts = milling::panel_milling(panel, height, thickness, &profile, uv_origin)?;
        cuts.extend(panel_holes(panel, height, thickness, &profile, uv_origin)?);
        let mut names = HashSet::new();
        for name in cuts.iter().filter_map(|cut| cut.str("Name")) {
            if !names.insert(name) {
                return Err(format!("duplicate cut name {name:?}"));
            }
        }
        properties.push(obj("Cuts", cuts));
    }

    Ok(obj("Obj", properties))
}

fn solid_node(
    solid: &Solid,
    materials: &HashMap<&str, &Material>,
    id: i32,
    offset: [f64; 3],
) -> Result<Node, String> {
    text_value(&solid.name, "name")?;
    let material = material_by_id(materials, &solid.material_id)?;
    bound_dimensions(solid.min, solid.max)?;
    let origin = solid.frame.origin;
    let rotation = check_frame(origin, solid.frame.rotation)?;
    let (native_type, shape, (lo, hi)) = match &solid.geometry {
        SolidGeometry::Extrusion { height, contours } => {
            if !positive_mm(*height) {
                return Err("extrusion height must be positive".into());
            }
            let profile = canonical_profile(input_rings(contours)?, |p| p, false)?;
            let shape = vec![
                real("Thickness", *height),
                leaf("Contour", Value::Blob(contour_blob(&profile.segments))),
                obj("ClipPlanes", vec![]),
            ];
            (
                NATIVE_EXTRUSION,
                shape,
                extrusion_bounds(&profile.segments, *height, origin, rotation),
            )
        }
        SolidGeometry::Revolution {
            height,
            bottom_radius,
            top_radius,
        } => {
            if ![*height, *bottom_radius, *top_radius]
                .into_iter()
                .all(positive_mm)
            {
                return Err("revolution height and radii must be positive".into());
            }
            let radius = bottom_radius.max(*top_radius);
            let points = [
                [radius, 0.0],
                [radius - bottom_radius, 0.0],
                [radius - top_radius, *height],
                [radius, *height],
            ];
            let section = [0, 1, 2, 3].map(|i| Seg::Line {
                a: points[i],
                b: points[(i + 1) % 4],
            });
            let shape = revolution_fields(radius, &section);
            let [u, v, normal] = frame_axes(rotation);
            let spread = [0, 1, 2].map(|i| u[i].hypot(v[i]));
            let end = [0, 1, 2].map(|i| origin[i] + height * normal[i]);
            let lo = [0, 1, 2].map(|i| {
                (origin[i] - bottom_radius * spread[i]).min(end[i] - top_radius * spread[i])
            });
            let hi = [0, 1, 2].map(|i| {
                (origin[i] + bottom_radius * spread[i]).max(end[i] + top_radius * spread[i])
            });
            (NATIVE_REVOLUTION, shape, (lo, hi))
        }
        SolidGeometry::Turned { profile } => {
            let ring = profile
                .iter()
                .copied()
                .map(input_segment)
                .collect::<Result<Vec<_>, _>>()?;
            let source = canonical_profile(vec![ring], |p| p, false)?;
            let (low, high) = contour::bounds(&source.segments).ok_or("empty turned profile")?;
            let outer_radius = high[0];
            if low[0] < -EPS || !positive_mm(outer_radius) {
                return Err(
                    "turned profile requires nonnegative radii and a positive outer radius".into(),
                );
            }
            // TFurnTrajectory sweeps a section around a circle. Its section x
            // points inward, so an x equal to the circle radius lies on the axis.
            let section: Vec<_> = source
                .segments
                .iter()
                .map(|&segment| {
                    map_segment(
                        segment,
                        |[radius, axial]| [outer_radius - radius, axial],
                        true,
                    )
                })
                .collect();
            let bounds = turned_bounds(&source.segments, origin, rotation);
            (
                NATIVE_REVOLUTION,
                revolution_fields(outer_radius, &section),
                bounds,
            )
        }
    };
    check_world_bounds(solid.min, solid.max, lo, hi)?;
    let mut metadata = Vec::new();
    if let Some(source) = &solid.source_part_id {
        metadata.push(("PERO_ORIGIN_PART_ID", checked_source_id(source)?));
    }
    if let Some(sku) = &solid.sku {
        text_value(sku, "SKU")?;
        metadata.push(("PERO_CATALOG_SKU", sku.as_str()));
    }
    let mut fields = vec![
        number("Type", native_type),
        string("Name", &solid.name),
        number("ID", id),
        trans(relative(origin, offset), rotation),
        material_params(("PERO_SOLID_ID", &solid.id), material, &metadata),
        string("Mat", &cad_material_name(material)),
    ];
    if let Some(value) = &solid.source_part_number {
        fields.push(string("ArtPos", checked_position(value)?));
    }
    fields.extend(shape);
    Ok(obj("Obj", fields))
}

fn revolution_fields(radius: f64, section: &[Seg]) -> Vec<Node> {
    vec![
        leaf(
            "Trajectory",
            Value::Blob(contour_blob(&[Seg::Circle {
                c: [0.0; 2],
                r: radius,
            }])),
        ),
        leaf("Contour", Value::Blob(contour_blob(section))),
    ]
}

fn bound_dimensions(min: [f64; 3], max: [f64; 3]) -> Result<[f64; 3], String> {
    let size = [0, 1, 2].map(|i| max[i] - min[i]);
    if !min.into_iter().chain(max).all(mm_in_range) || size.iter().any(|length| *length <= EPS) {
        return Err(
            "min and max must describe positive dimensions within the supported range".into(),
        );
    }
    Ok(size)
}

fn check_frame(origin: [f64; 3], rotation: [f64; 4]) -> Result<[f64; 4], String> {
    let norm = rotation
        .iter()
        .map(|value| value * value)
        .sum::<f64>()
        .sqrt();
    if !origin.into_iter().all(mm_in_range) || !norm.is_finite() || (norm - 1.0).abs() > EPS {
        return Err("frame requires an in-range origin and a unit quaternion".into());
    }
    Ok(rotation.map(|value| value / norm))
}

fn check_world_bounds(
    min: [f64; 3],
    max: [f64; 3],
    lo: [f64; 3],
    hi: [f64; 3],
) -> Result<(), String> {
    if (0..3).any(|i| (min[i] - lo[i]).abs() > EPS || (max[i] - hi[i]).abs() > EPS) {
        return Err(format!(
            "shape world bounds {lo:?} to {hi:?} must match min and max"
        ));
    }
    Ok(())
}

fn frame_axes([x, y, z, w]: [f64; 4]) -> [[f64; 3]; 3] {
    [
        [
            1.0 - 2.0 * (y * y + z * z),
            2.0 * (x * y + z * w),
            2.0 * (x * z - y * w),
        ],
        [
            2.0 * (x * y - z * w),
            1.0 - 2.0 * (x * x + z * z),
            2.0 * (y * z + x * w),
        ],
        [
            2.0 * (x * z + y * w),
            2.0 * (y * z - x * w),
            1.0 - 2.0 * (x * x + y * y),
        ],
    ]
}

fn extrusion_bounds(
    segments: &[Seg],
    height: f64,
    origin: [f64; 3],
    rotation: [f64; 4],
) -> ([f64; 3], [f64; 3]) {
    let [u, v, normal] = frame_axes(rotation);
    let along_world_axis = |i: usize| {
        let (min, max) = projection_bounds(segments, u[i], v[i]);
        let end = height * normal[i];
        (
            origin[i] + min + end.min(0.0),
            origin[i] + max + end.max(0.0),
        )
    };
    let [(lx, hx), (ly, hy), (lz, hz)] = [0, 1, 2].map(along_world_axis);
    ([lx, ly, lz], [hx, hy, hz])
}

fn turned_bounds(segments: &[Seg], origin: [f64; 3], rotation: [f64; 4]) -> ([f64; 3], [f64; 3]) {
    let [u, v, normal] = frame_axes(rotation);
    let spread = [0, 1, 2].map(|i| u[i].hypot(v[i]));
    let lo = [0, 1, 2].map(|i| origin[i] + projection_bounds(segments, -spread[i], normal[i]).0);
    let hi = [0, 1, 2].map(|i| origin[i] + projection_bounds(segments, spread[i], normal[i]).1);
    (lo, hi)
}

fn projection_bounds(segments: &[Seg], u: f64, v: f64) -> (f64, f64) {
    let scale = u.hypot(v);
    // Даже малый наклон длинного профиля может дать смещение больше допуска в мм.
    if scale == 0.0 {
        return (0.0, 0.0);
    }
    let [a, b] = [u / scale, v / scale];
    let project = |[x, y]: [f64; 2]| [a * x + b * y, a * y - b * x];
    let rotated: Vec<_> = segments
        .iter()
        .map(|s| map_segment(*s, project, false))
        .collect();
    let (lo, hi) = contour::bounds(&rotated).expect("validated contour");
    (scale * lo[0], scale * hi[0])
}

fn relative(point: [f64; 3], origin: [f64; 3]) -> [f64; 3] {
    [0, 1, 2].map(|i| point[i] - origin[i])
}

struct PanelGeometry {
    width: f64,
    height: f64,
    thickness: f64,
    origin: [f64; 3],
    rotation: [f64; 4],
    bend: Option<Vec<Seg>>,
}

fn flat_geometry(panel: &Panel, size: [f64; 3]) -> PanelGeometry {
    let (u_axis, v_axis, normal) = panel.plane.axes();
    let (origin, rotation) = match panel.plane {
        Plane::Xy => (panel.min, [0.0, 0.0, 0.0, 1.0]),
        Plane::Xz => (
            [panel.min[0], panel.min[1], panel.max[2]],
            [-FRAC_1_SQRT_2, 0.0, 0.0, FRAC_1_SQRT_2],
        ),
        Plane::Yz => (panel.min, [0.5, 0.5, 0.5, 0.5]),
    };
    PanelGeometry {
        width: size[u_axis],
        height: size[v_axis],
        thickness: size[normal],
        origin,
        rotation,
        bend: None,
    }
}

fn bent_geometry(panel: &Panel, bend: &Bend, height: f64) -> Result<PanelGeometry, String> {
    if !matches!(panel.plane, Plane::Xy) {
        return Err("a vertical circular bend requires plane xy".into());
    }
    let Bend {
        center: [x, z],
        outer_radius,
        thickness,
        start_degrees,
        arc_degrees,
    } = *bend;
    if ![x, z, start_degrees].into_iter().all(mm_in_range)
        || !positive_mm(outer_radius)
        || !positive_mm(thickness)
        || outer_radius - thickness <= EPS
        || !(arc_degrees > EPS && arc_degrees < 360.0)
    {
        return Err("invalid bend: require positive thickness below the outer radius, and arc in (0°, 360°)".into());
    }

    let start = start_degrees.rem_euclid(360.0).to_radians();
    let sweep = arc_degrees.to_radians();
    // Match BAZIS's circular development, using arcs no larger than 90°.
    let steps = (arc_degrees / 90.0).ceil() as usize;
    let arc_path = |radius: f64| -> Vec<Seg> {
        let point = |i: usize| {
            let angle = start + sweep * i as f64 / steps as f64;
            [radius * angle.cos(), radius * angle.sin()]
        };
        (0..steps)
            .map(|i| Seg::Arc {
                a: point(i),
                b: point(i + 1),
                c: [0.0, 0.0],
                ccw: true,
            })
            .collect()
    };
    let path = arc_path(outer_radius);
    let envelope = path
        .iter()
        .copied()
        .chain(arc_path(outer_radius - thickness))
        .collect::<Vec<_>>();
    let (lo, hi) = contour::bounds(&envelope).ok_or("empty bend path")?;
    if distance([panel.min[0], panel.min[2]], [lo[0] + x, lo[1] + z]) > EPS
        || distance([panel.max[0], panel.max[2]], [hi[0] + x, hi[1] + z]) > EPS
    {
        return Err("bend sector must match the panel world min and max".into());
    }
    Ok(PanelGeometry {
        width: outer_radius * sweep,
        height,
        thickness,
        origin: [x, panel.min[1], z],
        rotation: [0.0, 0.0, 0.0, 1.0],
        bend: Some(path),
    })
}

fn material_by_id<'a>(
    materials: &HashMap<&str, &'a Material>,
    id: &str,
) -> Result<&'a Material, String> {
    materials
        .get(id)
        .copied()
        .ok_or_else(|| format!("unknown material {id:?}"))
}

fn edge_node(edge: &Edge, elem: usize, material: &Material) -> Result<Node, String> {
    if !positive_mm(edge.thickness) || edge.width.is_some_and(|width| !positive_mm(width)) {
        return Err("edge band thickness and width must be positive".into());
    }
    let mut fields = vec![string("Mat", &material.name), real("Thick", edge.thickness)];
    if let Some(width) = edge.width {
        fields.push(real("Width", width));
    }
    fields.extend([
        number("Elem", elem as i32),
        string("Sign", &material.name),
        real("Overhung", 0.0),
        real("Allowance", 0.0),
        flag("Clip", false),
    ]);
    Ok(obj("Butt", fields))
}

fn panel_holes(
    panel: &Panel,
    height: f64,
    thickness: f64,
    profile: &Profile,
    uv_origin: [f64; 2],
) -> Result<Vec<Node>, String> {
    if panel.holes.len() > 1024 {
        return Err("panel exceeds 1024 circular cuts".into());
    }
    let mut seen = Vec::<&Hole>::new();
    let mut names = HashSet::new();
    panel
        .holes
        .iter()
        .enumerate()
        .map(|(i, hole)| {
            let label = match &hole.name {
                Some(name) => {
                    text_value(name, "hole name")?;
                    name.clone()
                }
                None => format!("{} · Ø{} × {} мм", i + 1, hole.diameter, hole.depth),
            };
            if !names.insert(label.clone()) {
                return Err(format!("duplicate hole name {label:?}"));
            }
            let center = local_point(panel.plane, height, hole.center, uv_origin);
            let cut = hole_cut(hole, center, thickness, profile, &label)?;
            if seen.iter().any(|other| {
                distance(other.center, hole.center) <= (other.diameter + hole.diameter) / 2.0 + 0.01
            }) {
                return Err(format!("hole {label:?}: circular cuts must be disjoint"));
            }
            seen.push(hole);
            Ok(cut)
        })
        .collect()
}

// BAZIS 10.6 saves a panel-owned circular operation as a Cut with a circular path.
// The path radius and profile width are equal. The contour's y values are the
// operation's interval along the native normal, measured from the min face.
fn hole_cut(
    hole: &Hole,
    center: [f64; 2],
    thickness: f64,
    profile: &Profile,
    label: &str,
) -> Result<Node, String> {
    if !hole.center.into_iter().all(mm_in_range)
        || !positive_mm(hole.diameter)
        || !positive_mm(hole.depth)
        || hole.depth > thickness + EPS
    {
        return Err(format!(
            "hole {label:?}: invalid center, diameter or depth for this panel"
        ));
    }
    let radius = hole.diameter / 2.0;
    if !profile.contains_circle(center, radius) {
        return Err(format!(
            "hole {label:?}: circle must fit inside the panel material"
        ));
    }
    let (mut start, mut end) = match hole.face {
        Face::Min => (0.0, hole.depth.min(thickness)),
        Face::Max => ((thickness - hole.depth).max(0.0), thickness),
    };
    // Extend beyond the entry face (and the exit face for a through hole) so
    // the cut actually opens, as in the native reference's circular milling.
    if start <= EPS {
        start = -0.1;
    }
    if thickness - end <= EPS {
        end = thickness + 0.1;
    }
    let cutter = rectangle([0.0, start], [radius, end]);
    Ok(cut_record(
        label,
        "BAZIS_AUTO_CIRCULAR_MILLING_V1",
        &cutter,
        &[Seg::Circle {
            c: center,
            r: radius,
        }],
    ))
}

fn cut_record(name: &str, sign: &str, section: &[Seg], path: &[Seg]) -> Node {
    obj(
        "Cut",
        vec![
            string("Name", name),
            string("Sign", sign),
            number("Elem", -1),
            real("Thickness", 0.0),
            leaf("Contour", Value::Blob(contour_blob(section))),
            leaf("Trajectory", Value::Blob(contour_blob(path))),
        ],
    )
}

fn camera(min: [f64; 3], max: [f64; 3], view: Option<&SketchView>) -> Node {
    let center = [0, 1, 2].map(|i| (min[i] + max[i]) / 2.0);
    let span = [0, 1, 2]
        .into_iter()
        .map(|i| max[i] - min[i])
        .fold(0.0, f64::max);
    let (pitch, yaw) = match view {
        Some(view) => {
            // OrbitControls оставляет 0,01 рад до полюсов. В БАЗИСе знак азимута обратный.
            let limit = FRAC_PI_2 - 0.01;
            (
                view.elevation.clamp(-limit, limit).to_degrees(),
                -view.azimuth.to_degrees(),
            )
        }
        // У прежних сцен фасады со стороны −Z.
        None => (18.0, 152.0),
    };
    let (sx, cx) = (pitch.to_radians() / 2.0).sin_cos();
    let (sy, cy) = (yaw.to_radians() / 2.0).sin_cos();
    obj(
        "Camera",
        vec![
            flag("Trackball", false),
            real("AngleX", pitch),
            real("AngleY", yaw),
            real("MoveX", 0.0),
            real("MoveY", 0.0),
            real("Scale", 0.7 / span),
            xyz("FixedPos", center),
            real("PerspAspect", 5.0),
            xyz("NavPos", center),
            real("NavAngleOfView", 60.0),
            obj(
                "NavRot",
                vec![
                    real("x", sx * cy),
                    real("y", cx * sy),
                    real("z", sx * sy),
                    real("q", cx * cy),
                ],
            ),
        ],
    )
}

fn xyz(name: &str, position: [f64; 3]) -> Node {
    let [x, y, z] = position;
    obj(name, vec![real("x", x), real("y", y), real("z", z)])
}

fn trans(origin: [f64; 3], rotation: [f64; 4]) -> Node {
    let [x, y, z] = origin;
    let [rx, ry, rz, rw] = rotation;
    obj(
        "Trans",
        vec![
            real("X", x),
            real("Y", y),
            real("Z", z),
            real("Rx", rx),
            real("Ry", ry),
            real("Rz", rz),
            real("Rw", rw),
        ],
    )
}

fn user_params(entries: &[(&str, &str)]) -> Node {
    let vars = entries
        .iter()
        .map(|(name, value)| obj("Var", vec![string("Name", name), string("Value", value)]))
        .collect();
    obj("Params", vec![obj("User", vars)])
}

fn cad_material_name(material: &Material) -> String {
    match &material.base_material_id {
        Some(_) => format!("{} [{}]", material.name, material.id),
        None => material.name.clone(),
    }
}

fn material_params(identity: (&str, &str), material: &Material, extra: &[(&str, &str)]) -> Node {
    let mut values = vec![
        identity,
        ("PERO_MATERIAL_ID", material.id.as_str()),
        ("PERO_MATERIAL_COLOR", material.color.as_str()),
    ];
    values.extend_from_slice(extra);
    if let Some(source) = &material.source_material_id {
        values.push(("PERO_MATERIAL_ORIGIN_ID", source));
    }
    if let Some(product) = &material.product {
        values.push(("PERO_MATERIAL_MANUFACTURER", &product.manufacturer));
        values.push(("PERO_MATERIAL_ARTICLE", &product.article));
        values.push(("PERO_MATERIAL_DECOR", &product.decor));
        if let Some(collection) = &product.collection {
            values.push(("PERO_MATERIAL_COLLECTION", collection));
        }
        if let Some(source) = &product.source {
            values.push(("PERO_MATERIAL_SOURCE", source));
        }
    }
    if let Some(estimated) = material.appearance_estimate {
        values.push((
            "PERO_MATERIAL_APPEARANCE_ESTIMATED",
            if estimated { "true" } else { "false" },
        ));
    }
    if let Some(estimated) = material.thickness_estimate {
        values.push((
            "PERO_MATERIAL_THICKNESS_ESTIMATED",
            if estimated { "true" } else { "false" },
        ));
    }
    if let Some(base) = &material.base_material_id {
        values.push(("PERO_MATERIAL_BASE_ID", base));
        values.push(("PERO_MATERIAL_BASE_NAME", &material.name));
    }
    if let Some(layers) = &material.panel_layers {
        values.push(("PERO_MATERIAL_PANEL_CORE", &layers.core));
        values.push(("PERO_MATERIAL_FRONT_FACE", &layers.front));
        values.push(("PERO_MATERIAL_BACK_FACE", &layers.back));
    }
    let rotation = material
        .texture
        .as_ref()
        .and_then(|t| t.rotation_deg)
        .map(|v| v.to_string());
    let scale = material
        .texture
        .as_ref()
        .and_then(|t| t.scale_mm)
        .map(|v| v.to_string());
    let scale_y = material
        .texture
        .as_ref()
        .and_then(|t| t.scale_mm_y)
        .map(|v| v.to_string());
    if let Some(texture) = &material.texture {
        values.push(("PERO_TEXTURE_IMAGE", &texture.image));
        if let Some(value) = &rotation {
            values.push(("PERO_TEXTURE_ROTATION_DEG", value));
        }
        if let Some(value) = &scale {
            values.push(("PERO_TEXTURE_SCALE_MM", value));
        }
        if let Some(value) = &scale_y {
            values.push(("PERO_TEXTURE_SCALE_MM_Y", value));
        }
    }
    user_params(&values)
}

fn obj(name: &str, children: Vec<Node>) -> Node {
    Node {
        name: name.into(),
        value: Value::Obj,
        children,
    }
}

fn leaf(name: &str, value: Value) -> Node {
    Node {
        name: name.into(),
        value,
        children: vec![],
    }
}

fn number(name: &str, value: i32) -> Node {
    let value = match u8::try_from(value) {
        Ok(small) => Value::U8(small),
        Err(_) => Value::I32(value),
    };
    leaf(name, value)
}

fn string(name: &str, value: &str) -> Node {
    leaf(name, Value::Str(value.into()))
}

fn real(name: &str, value: f64) -> Node {
    leaf(name, Value::F64(value))
}

fn flag(name: &str, value: bool) -> Node {
    leaf(name, if value { Value::True } else { Value::False })
}

fn checked_source_id(value: &str) -> Result<&str, String> {
    if value.is_empty()
        || value.len() > 200
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._~:/-".contains(&c))
    {
        return Err("invalid source ID".into());
    }
    Ok(value)
}

fn checked_position(value: &str) -> Result<&str, String> {
    text_value(value, "source part number")?;
    // Как в readSourcePartNumber: форматирующие символы Unicode и разделители строк
    // не входят в позицию. Управляющие символы уже проверены в text_value.
    let formatting = |c: char| {
        matches!(c as u32,
        0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 | 0x180e |
        0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x2064 | 0x2066..=0x206f | 0xfeff |
        0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3 |
        0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f)
    };
    if value.encode_utf16().count() > 120 || value.trim() != value || value.chars().any(formatting)
    {
        return Err("invalid source part number".into());
    }
    Ok(value)
}

fn text_value(value: &str, field: &str) -> Result<(), String> {
    if value.trim().is_empty() || value.chars().any(char::is_control) {
        return Err(format!(
            "{field} must be non-empty and contain no control characters"
        ));
    }
    Ok(())
}

fn mm_in_range(value: f64) -> bool {
    value.abs() <= MAX_MM
}

fn positive_mm(value: f64) -> bool {
    value > EPS && mm_in_range(value)
}

struct Profile {
    segments: Vec<Seg>,
    segment_indices: Vec<Vec<usize>>,
    rings: Vec<Vec<[f64; 2]>>,
}

impl Profile {
    fn segment_index(&self, edge: &Edge) -> Result<usize, String> {
        self.segment_indices
            .get(edge.contour_index)
            .and_then(|ring| ring.get(edge.segment_index))
            .copied()
            .ok_or_else(|| {
                format!(
                    "edge references missing contour segment {}:{}",
                    edge.contour_index, edge.segment_index
                )
            })
    }

    fn contains_circle(&self, center: [f64; 2], radius: f64) -> bool {
        point_inside(center, &self.rings[0])
            && self.rings[1..]
                .iter()
                .all(|ring| !point_inside(center, ring))
            && self
                .segments
                .iter()
                .all(|segment| segment_distance(center, segment) > radius + EPS)
    }
}

fn profile(panel: &Panel, width: f64, height: f64, uv_origin: [f64; 2]) -> Result<Profile, String> {
    let xy = |p| local_point(panel.plane, height, p, uv_origin);
    let reflect = matches!(panel.plane, Plane::Xz);
    let rings = match &panel.contours {
        None => vec![rectangle([0.0, 0.0], [width, height]).to_vec()],
        Some(contours) => input_rings(contours)?,
    };
    let profile = canonical_profile(rings, xy, reflect)?;
    let (lo, hi) = contour::bounds(&profile.segments).ok_or("empty panel contour")?;
    let [u, v] = uv_origin;
    if distance(lo, [-u, -v]) > EPS || distance(hi, [width - u, height - v]) > EPS {
        return Err("contour bounds must match the panel min and max in its plane".into());
    }
    Ok(profile)
}

fn input_rings(contours: &[Vec<Segment>]) -> Result<Vec<Vec<Seg>>, String> {
    contours
        .iter()
        .map(|ring| ring.iter().copied().map(input_segment).collect())
        .collect()
}

fn canonical_profile(
    rings: Vec<Vec<Seg>>,
    xy: impl Fn([f64; 2]) -> [f64; 2],
    reflect: bool,
) -> Result<Profile, String> {
    if rings.is_empty() || rings.iter().any(Vec::is_empty) {
        return Err("contours must contain an outer loop and no empty loops".into());
    }

    let mut segments = Vec::new();
    let mut segment_indices = Vec::new();
    let mut polygons = Vec::new();
    let mut point_count = 0;
    for (i, mut ring) in rings.into_iter().enumerate() {
        if ring.len() != 1 && ring.iter().any(|s| matches!(s, Seg::Circle { .. })) {
            return Err("a circle must occupy its own contour loop".into());
        }
        for j in 0..ring.len() {
            let (_, end) = contour::ends(&ring[j]);
            let (start, _) = contour::ends(&ring[(j + 1) % ring.len()]);
            if distance(end, start) > EPS {
                return Err(format!(
                    "contour {i} does not close in segment order at segment {j}"
                ));
            }
        }
        let mut polygon = Vec::new();
        for segment in &mut ring {
            *segment = map_segment(*segment, &xy, reflect);
            let points = contour::tessellate(segment, 0.05);
            point_count += points.len();
            if point_count > 4096 {
                return Err("contour exceeds 4096 tessellated points".into());
            }
            polygon.extend(points);
        }
        let area = signed_area(&polygon);
        let reverse = (area > 0.0) != (i == 0);
        let offset = segments.len();
        let indices = offset..offset + ring.len();
        if reverse {
            segment_indices.push(indices.rev().collect());
            segments.extend(ring.iter().rev().map(contour::reversed));
            polygon.reverse();
        } else {
            segment_indices.push(indices.collect());
            segments.extend(ring);
        }
        polygons.push(polygon);
    }
    contour::validate(&segments)?;
    for (i, cutout) in polygons[1..].iter().enumerate() {
        if !point_inside(cutout[0], &polygons[0]) {
            return Err(format!(
                "contour {} must lie inside the outer contour",
                i + 1
            ));
        }
        if polygons[1..]
            .iter()
            .enumerate()
            .any(|(j, other)| i != j && point_inside(cutout[0], other))
        {
            return Err("cutouts must not contain one another".into());
        }
    }
    Ok(Profile {
        segments,
        segment_indices,
        rings: polygons,
    })
}

fn input_segment(segment: Segment) -> Result<Seg, String> {
    let valid_endpoints =
        |a: [f64; 2], b: [f64; 2]| a.into_iter().chain(b).all(mm_in_range) && distance(a, b) > EPS;
    match segment {
        Segment::Line { start: a, end: b } if valid_endpoints(a, b) => Ok(Seg::Line { a, b }),
        Segment::Arc {
            start: a,
            end: b,
            center: c,
            clockwise,
        } if valid_endpoints(a, b)
            && c.into_iter().all(mm_in_range)
            && (distance(a, c) - distance(b, c)).abs() <= EPS =>
        {
            Ok(Seg::Arc {
                a,
                b,
                c,
                ccw: !clockwise,
            })
        }
        Segment::Circle {
            center: c,
            radius: r,
        } if c.into_iter().all(mm_in_range) && positive_mm(r) => Ok(Seg::Circle { c, r }),
        _ => Err(
            "contour has a degenerate line or arc, invalid radius or out-of-range coordinate"
                .into(),
        ),
    }
}

fn map_segment(segment: Seg, xy: impl Fn([f64; 2]) -> [f64; 2], reflect: bool) -> Seg {
    match segment {
        Seg::Line { a, b } => Seg::Line { a: xy(a), b: xy(b) },
        Seg::Arc { a, b, c, ccw } => Seg::Arc {
            a: xy(a),
            b: xy(b),
            c: xy(c),
            ccw: ccw ^ reflect,
        },
        Seg::Circle { c, r } => Seg::Circle { c: xy(c), r },
    }
}

fn local_point(plane: Plane, height: f64, [u, v]: [f64; 2], [x, y]: [f64; 2]) -> [f64; 2] {
    let v = if matches!(plane, Plane::Xz) {
        height - v
    } else {
        v
    };
    [u - x, v - y]
}

fn rectangle([x0, y0]: [f64; 2], [x1, y1]: [f64; 2]) -> [Seg; 4] {
    let corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    [0, 1, 2, 3].map(|i| Seg::Line {
        a: corners[i],
        b: corners[(i + 1) % 4],
    })
}

fn signed_area(ring: &[[f64; 2]]) -> f64 {
    ring.iter()
        .zip(ring.iter().cycle().skip(1))
        .map(|(a, b)| a[0] * b[1] - a[1] * b[0])
        .sum::<f64>()
        / 2.0
}

fn point_inside([x, y]: [f64; 2], ring: &[[f64; 2]]) -> bool {
    let mut inside = false;
    for (&[ax, ay], &[bx, by]) in ring.iter().zip(ring.iter().cycle().skip(1)) {
        if (ay > y) != (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay) {
            inside = !inside;
        }
    }
    inside
}

fn distance(a: [f64; 2], b: [f64; 2]) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

fn segment_distance(p: [f64; 2], segment: &Seg) -> f64 {
    match *segment {
        Seg::Line { a, b } => {
            let [dx, dy] = [b[0] - a[0], b[1] - a[1]];
            let t =
                (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
            distance(p, [a[0] + t * dx, a[1] + t * dy])
        }
        Seg::Arc { a, b, c, ccw } => {
            let angle = |q: [f64; 2]| (q[1] - c[1]).atan2(q[0] - c[0]);
            let direction = if ccw { 1.0 } else { -1.0 };
            let sweep = |q| ((angle(q) - angle(a)) * direction).rem_euclid(std::f64::consts::TAU);
            if sweep(p) <= sweep(b) {
                (distance(p, c) - distance(a, c)).abs()
            } else {
                distance(p, a).min(distance(p, b))
            }
        }
        Seg::Circle { c, r } => (distance(p, c) - r).abs(),
    }
}

// Contour serialization adapted from Dowel Craft, MIT, export.rs at c92d882.
fn contour_blob(segments: &[Seg]) -> Vec<u8> {
    let mut bytes = (segments.len() as u32).to_le_bytes().to_vec();
    for &segment in segments {
        match segment {
            Seg::Line { a, b } => {
                bytes.push(0x10);
                bytes.extend(a.into_iter().chain(b).flat_map(f64::to_le_bytes));
            }
            Seg::Arc { a, b, c, ccw } => {
                bytes.push(0x12);
                bytes.extend(c.into_iter().chain(a).chain(b).flat_map(f64::to_le_bytes));
                bytes.push(u8::from(ccw));
            }
            Seg::Circle { c, r } => {
                bytes.push(0x11);
                bytes.extend(c.into_iter().chain([r]).flat_map(f64::to_le_bytes));
            }
        }
    }
    bytes
}

// The native header uses a PNG preview. BAZIS generates a model preview on save.
fn blank_preview() -> Vec<u8> {
    include_bytes!("preview.png").to_vec()
}
