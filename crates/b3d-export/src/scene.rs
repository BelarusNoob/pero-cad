use std::collections::BTreeMap;

use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scene {
    pub units: Units,
    pub name: String,
    pub modules: Vec<Module>,
    pub materials: Vec<Material>,
    pub panels: Vec<Panel>,
    #[serde(default)]
    pub groups: Vec<Group>,
    #[serde(default, rename = "explicitGroupFrames")]
    pub explicit_group_frames: bool,
    #[serde(default, rename = "sketchView", deserialize_with = "optional_object")]
    pub sketch_view: Option<SketchView>,
    #[serde(default)]
    pub solids: Vec<Solid>,
    #[serde(rename = "bounds")]
    pub _bounds: Option<Bounds>,
    #[serde(default, rename = "motions")]
    pub _motions: Vec<serde_json::Value>,
    #[serde(default, rename = "motionWarnings")]
    pub _motion_warnings: Vec<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SketchView {
    pub azimuth: f64,
    pub elevation: f64,
}

// Пропущенное поле допустимо. Для заданного поля требуем объект, поскольку
// serde умеет читать структуру и из массива, а Option принимает null.
fn optional_object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    struct Object<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Object<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a JSON object")
        }

        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<T, A::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }
    input
        .deserialize_map(Object(std::marker::PhantomData))
        .map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bounds {
    #[serde(rename = "min")]
    pub _min: [f64; 3],
    #[serde(rename = "max")]
    pub _max: [f64; 3],
}

#[derive(Debug, Deserialize)]
pub enum Units {
    #[serde(rename = "mm")]
    Millimetres,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Module {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Group {
    pub id: String,
    pub module_id: String,
    pub parent_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub translation: [f64; 3],
    #[serde(default)]
    pub properties: BTreeMap<String, String>,
    pub linear_motion: Option<LinearMotion>,
    #[serde(default, deserialize_with = "optional_object")]
    pub rotation_motion: Option<RotationMotion>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinearMotion {
    pub origin: [f64; 3],
    pub delta: [f64; 3],
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RotationMotion {
    pub origin: [f64; 3],
    pub axis: [f64; 3],
    pub angle_degrees: f64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Material {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(rename = "kind")]
    pub _kind: Option<String>,
    #[serde(rename = "thickness")]
    pub _thickness: Option<f64>,
    #[serde(rename = "unit")]
    pub _unit: Option<MaterialUnit>,
    #[serde(rename = "stockForm")]
    pub _stock_form: Option<MaterialStockForm>,
    #[serde(rename = "stockWidth")]
    pub _stock_width: Option<f64>,
    #[serde(rename = "baseMaterialId")]
    pub base_material_id: Option<String>,
    #[serde(rename = "sourceMaterialId")]
    pub source_material_id: Option<String>,
    #[serde(rename = "appearanceEstimate")]
    pub appearance_estimate: Option<bool>,
    #[serde(rename = "thicknessEstimate")]
    pub thickness_estimate: Option<bool>,
    #[serde(rename = "panelLayers")]
    pub panel_layers: Option<MaterialPanelLayers>,
    #[serde(rename = "roughness")]
    pub _roughness: Option<f64>,
    pub product: Option<MaterialProduct>,
    pub texture: Option<MaterialTexture>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MaterialPanelLayers {
    pub core: String,
    pub front: String,
    pub back: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MaterialProduct {
    pub manufacturer: String,
    pub article: String,
    pub decor: String,
    pub collection: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaterialTexture {
    pub image: String,
    pub rotation_deg: Option<f64>,
    pub scale_mm: Option<f64>,
    pub scale_mm_y: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub enum MaterialUnit {
    #[serde(rename = "м²")]
    SquareMetres,
    #[serde(rename = "м")]
    Metres,
    #[serde(rename = "шт")]
    Pieces,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MaterialStockForm {
    LinearProfile,
    TurnedBlank,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Panel {
    pub id: String,
    pub source_part_number: Option<String>,
    pub source_part_id: Option<String>,
    pub module_id: String,
    pub group_id: Option<String>,
    pub name: String,
    pub material_id: String,
    pub plane: Plane,
    pub min: [f64; 3],
    pub max: [f64; 3],
    #[serde(rename = "role")]
    pub _role: Option<String>,
    pub frame: Option<PanelFrame>,
    pub bend: Option<Bend>,
    pub contours: Option<Vec<Vec<Segment>>>,
    #[serde(default)]
    pub edges: Vec<Edge>,
    #[serde(default)]
    pub holes: Vec<Hole>,
    #[serde(default)]
    pub milling: Vec<Milling>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Milling {
    pub id: String,
    pub name: String,
    pub face: Face,
    #[serde(default)]
    pub boundary: Option<MillingBoundary>,
    pub path: Vec<Segment>,
    pub profile: Vec<[f64; 2]>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MillingBoundary {
    EdgeOpen,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelFrame {
    pub origin: [f64; 3],
    pub rotation: [f64; 4],
    pub width: f64,
    pub height: f64,
    pub thickness: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Solid {
    pub id: String,
    pub source_part_number: Option<String>,
    pub source_part_id: Option<String>,
    pub module_id: String,
    pub group_id: Option<String>,
    pub name: String,
    pub material_id: String,
    pub min: [f64; 3],
    pub max: [f64; 3],
    #[serde(rename = "role")]
    pub _role: Option<String>,
    pub sku: Option<String>,
    pub frame: SolidFrame,
    pub geometry: SolidGeometry,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolidFrame {
    pub origin: [f64; 3],
    pub rotation: [f64; 4],
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SolidGeometry {
    Extrusion {
        height: f64,
        contours: Vec<Vec<Segment>>,
    },
    Revolution {
        height: f64,
        bottom_radius: f64,
        top_radius: f64,
    },
    Turned {
        profile: Vec<Segment>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bend {
    pub center: [f64; 2],
    pub outer_radius: f64,
    pub thickness: f64,
    pub start_degrees: f64,
    pub arc_degrees: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Plane {
    Xy,
    Xz,
    Yz,
}

impl Plane {
    pub fn axes(self) -> (usize, usize, usize) {
        match self {
            Self::Xy => (0, 1, 2),
            Self::Xz => (0, 2, 1),
            Self::Yz => (1, 2, 0),
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum Segment {
    Line {
        start: [f64; 2],
        end: [f64; 2],
    },
    Arc {
        start: [f64; 2],
        end: [f64; 2],
        center: [f64; 2],
        clockwise: bool,
    },
    Circle {
        center: [f64; 2],
        radius: f64,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edge {
    #[serde(default)]
    pub contour_index: usize,
    pub segment_index: usize,
    pub material_id: String,
    pub thickness: f64,
    pub width: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hole {
    pub name: Option<String>,
    pub center: [f64; 2],
    pub diameter: f64,
    pub depth: f64,
    pub face: Face,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Face {
    Min,
    Max,
}
