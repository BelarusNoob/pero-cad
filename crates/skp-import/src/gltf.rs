use crate::{Result, geometry::Vertex, material::Paint};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const OUTPUT_LIMIT: usize = 96 * 1024 * 1024;
const IMAGE_LIMIT: usize = 16 * 1024 * 1024;
pub const LINE_MATERIAL: &str = "skp-reference-lines";
pub const LINE_NAME: &str = "Опорные линии SketchUp";
pub const LINE_COLOR: [u8; 3] = [54, 88, 79];

#[derive(Clone, Copy)]
pub struct Bounds {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

impl Bounds {
    pub fn empty() -> Self {
        Self {
            min: [f32::INFINITY; 3],
            max: [f32::NEG_INFINITY; 3],
        }
    }

    fn add(&mut self, value: [f32; 3]) {
        for (i, point) in value.into_iter().enumerate() {
            self.min[i] = self.min[i].min(point);
            self.max[i] = self.max[i].max(point);
        }
    }

    pub fn include(&mut self, other: Self) {
        self.add(other.min);
        self.add(other.max);
    }

    pub fn mm(self) -> ([f64; 3], [f64; 3]) {
        (
            self.min.map(|n| f64::from(n) * 1000.),
            self.max.map(|n| f64::from(n) * 1000.),
        )
    }
}

#[derive(Default)]
pub struct Gltf {
    bin: Vec<u8>,
    views: Vec<Value>,
    accessors: Vec<Value>,
    materials: Vec<Value>,
    material_index: BTreeMap<(u16, bool, bool), usize>,
    line_material: Option<usize>,
    textures: Vec<Value>,
    texture_index: BTreeMap<(u16, bool), usize>,
    images: Vec<Value>,
    image_index: BTreeMap<u16, usize>,
    image_bytes: usize,
    meshes: Vec<Value>,
    nodes: Vec<Value>,
}

fn put_u32(bytes: &mut Vec<u8>, value: usize) {
    bytes.extend_from_slice(&(value as u32).to_le_bytes());
}

fn encode_glb(doc: &Value, bin: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut json = serde_json::to_vec(doc).map_err(|_| "Не удалось записать 3D-модель SKP.")?;
    json.resize(json.len().next_multiple_of(4), b' ');
    let length = 20 + json.len() + bin.map_or(0, |bytes| 8 + bytes.len());
    if length > OUTPUT_LIMIT {
        return Err("Готовая 3D-модель SKP превышает допустимый размер.");
    }
    let mut glb = Vec::with_capacity(length);
    glb.extend_from_slice(b"glTF");
    put_u32(&mut glb, 2);
    put_u32(&mut glb, length);
    put_u32(&mut glb, json.len());
    glb.extend_from_slice(b"JSON");
    glb.extend_from_slice(&json);
    if let Some(bin) = bin {
        put_u32(&mut glb, bin.len());
        glb.extend_from_slice(b"BIN\0");
        glb.extend_from_slice(bin);
    }
    Ok(glb)
}

fn linear(value: u8) -> f64 {
    let value = f64::from(value) / 255.;
    if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    }
}

impl Gltf {
    fn view(&mut self, length: usize, vertex_data: bool) -> Result<usize> {
        let at = self.bin.len().next_multiple_of(4);
        if at + length > OUTPUT_LIMIT {
            return Err("Готовая 3D-модель SKP превышает допустимый размер.");
        }
        self.bin.resize(at, 0);
        let index = self.views.len();
        let mut view = json!({ "buffer": 0, "byteOffset": at, "byteLength": length });
        if vertex_data {
            view["target"] = json!(34962);
        }
        self.views.push(view);
        self.bin.reserve(length);
        Ok(index)
    }

    fn attribute<T, const N: usize>(
        &mut self,
        vertices: &[T],
        get: impl Fn(&T) -> [f32; N],
        bounds: Option<Bounds>,
    ) -> Result<usize> {
        let view = self.view(vertices.len() * N * 4, true)?;
        for vertex in vertices {
            for value in get(vertex) {
                self.bin.extend_from_slice(&value.to_le_bytes());
            }
        }
        let index = self.accessors.len();
        let kind = match N {
            1 => "SCALAR",
            2 => "VEC2",
            3 => "VEC3",
            _ => unreachable!("Недопустимый размер атрибута вершины."),
        };
        let mut accessor = json!({ "bufferView": view, "componentType": 5126,
            "count": vertices.len(), "type": kind });
        if let Some(bounds) = bounds {
            accessor["min"] = json!(bounds.min);
            accessor["max"] = json!(bounds.max);
        }
        self.accessors.push(accessor);
        Ok(index)
    }

    fn material(
        &mut self,
        paint: &Paint<'_>,
        double_sided: bool,
        clamp_to_edge: bool,
    ) -> Result<usize> {
        let key = (paint.slot, double_sided, clamp_to_edge);
        if let Some(&index) = self.material_index.get(&key) {
            return Ok(index);
        }
        let mut color = paint.color.map(linear);
        if paint.texture.is_some() && !paint.colorized {
            color = [1.; 3];
        }
        let mut pbr = json!({ "baseColorFactor": [color[0], color[1], color[2], paint.opacity],
            "roughnessFactor": paint.roughness, "metallicFactor": paint.metallic });
        if let Some(image) = &paint.texture {
            let texture_key = (paint.slot, clamp_to_edge);
            let texture = if let Some(&index) = self.texture_index.get(&texture_key) {
                index
            } else {
                let source = if let Some(&index) = self.image_index.get(&paint.slot) {
                    index
                } else {
                    self.image_bytes += image.bytes.len();
                    if self.image_bytes > IMAGE_LIMIT {
                        return Err("Встроенные текстуры SKP превышают 16 МиБ суммарно.");
                    }
                    let view = self.view(image.bytes.len(), false)?;
                    self.bin.extend_from_slice(image.bytes);
                    let index = self.images.len();
                    self.images
                        .push(json!({ "bufferView": view, "mimeType": image.mime }));
                    self.image_index.insert(paint.slot, index);
                    index
                };
                let index = self.textures.len();
                self.textures
                    .push(json!({ "source": source, "sampler": usize::from(clamp_to_edge) }));
                self.texture_index.insert(texture_key, index);
                index
            };
            pbr["baseColorTexture"] = json!({ "index": texture });
        }
        let mut material = json!({ "name": paint.name, "doubleSided": double_sided,
            "pbrMetallicRoughness": pbr, "extras": { "materialId": paint.id } });
        if paint.opacity < 1.
            || paint
                .texture
                .as_ref()
                .is_some_and(|texture| texture.has_alpha)
        {
            material["alphaMode"] = json!("BLEND");
        }
        let index = self.materials.len();
        self.materials.push(material);
        self.material_index.insert(key, index);
        Ok(index)
    }

    pub fn primitive(
        &mut self,
        vertices: &[Vertex],
        paint: &Paint<'_>,
        double_sided: bool,
        clamp_to_edge: bool,
    ) -> Result<(Value, Bounds)> {
        let mut bounds = Bounds::empty();
        for vertex in vertices {
            bounds.add(vertex.position);
        }
        let position = self.attribute(vertices, |v| v.position, Some(bounds))?;
        let normal = self.attribute(vertices, |v| v.normal, None)?;
        let uv = self.attribute(vertices, |v| v.uv, None)?;
        let material = self.material(paint, double_sided, clamp_to_edge)?;
        let mut attributes = json!({ "POSITION": position, "NORMAL": normal, "TEXCOORD_0": uv });
        if vertices.iter().any(|vertex| vertex.texture_face > 0.) {
            let q = self.attribute(vertices, |vertex| [vertex.texture_q], None)?;
            let face = self.attribute(vertices, |vertex| [vertex.texture_face], None)?;
            attributes["_PERO_Q"] = json!(q);
            attributes["_PERO_FACE"] = json!(face);
        }
        Ok((
            json!({ "mode": 4, "material": material, "attributes": attributes }),
            bounds,
        ))
    }

    pub fn lines(&mut self, positions: &[[f32; 3]]) -> Result<(Value, Bounds)> {
        let mut bounds = Bounds::empty();
        for &position in positions {
            bounds.add(position);
        }
        let position = self.attribute(positions, |point| *point, Some(bounds))?;
        let material = *self.line_material.get_or_insert_with(|| {
            let index = self.materials.len();
            let [r, g, b] = LINE_COLOR.map(linear);
            self.materials.push(
                json!({ "name": LINE_NAME, "extras": { "materialId": LINE_MATERIAL },
                "pbrMetallicRoughness": { "baseColorFactor": [r, g, b, 1.] } }),
            );
            index
        });
        Ok((
            json!({ "mode": 1, "material": material, "attributes": { "POSITION": position } }),
            bounds,
        ))
    }

    pub fn part(&mut self, name: &str, primitives: Vec<Value>, extras: Value) -> usize {
        let mesh = self.meshes.len();
        self.meshes
            .push(json!({ "name": name, "primitives": primitives }));
        let index = self.nodes.len();
        self.nodes
            .push(json!({ "name": name, "mesh": mesh, "extras": extras }));
        index
    }

    pub fn group(&mut self, name: &str, children: Vec<usize>, extras: Value) -> usize {
        let index = self.nodes.len();
        self.nodes
            .push(json!({ "name": name, "children": children, "extras": extras }));
        index
    }

    pub fn empty_scene() -> Result<Vec<u8>> {
        encode_glb(
            &json!({ "asset": { "version": "2.0" }, "scene": 0, "scenes": [{}] }),
            None,
        )
    }

    pub fn finish(mut self, name: &str, root: usize) -> Result<Vec<u8>> {
        self.bin.resize(self.bin.len().next_multiple_of(4), 0);
        let mut doc = json!({ "asset": { "version": "2.0", "generator": "PERO CAD SKP" },
            "scene": 0, "scenes": [{ "name": name, "nodes": [root] }], "nodes": self.nodes,
            "meshes": self.meshes, "materials": self.materials, "accessors": self.accessors,
            "bufferViews": self.views, "buffers": [{ "byteLength": self.bin.len() }] });
        if !self.images.is_empty() {
            doc["images"] = json!(self.images);
            doc["textures"] = json!(self.textures);
            let mut samplers = vec![
                json!({ "wrapS": 10497, "wrapT": 10497, "magFilter": 9729, "minFilter": 9987 }),
            ];
            if self.texture_index.keys().any(|&(_, clamped)| clamped) {
                samplers.push(
                    json!({ "wrapS": 33071, "wrapT": 33071, "magFilter": 9729, "minFilter": 9987 }),
                );
            }
            doc["samplers"] = json!(samplers);
        }
        encode_glb(&doc, Some(&self.bin))
    }
}
