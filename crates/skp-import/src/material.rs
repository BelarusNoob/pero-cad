use crate::{Result, label, pbr::Maps};
use skpwright::{Material, Model};

pub(crate) const MAX_TEXTURE_DIMENSION: u32 = 4096;
pub(crate) const MAX_TEXTURE_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const TEXTURE_BUDGET_ERROR: &str = "Встроенные текстуры SKP превышают 16 МиБ суммарно.";

pub struct Paint<'a> {
    pub slot: u16,
    pub id: String,
    pub name: String,
    pub color: [u8; 3],
    pub opacity: f64,
    pub texture: Option<Image<'a>>,
    pub colorized: bool,
    pub applied_size: Option<(f64, f64)>,
    pub roughness: f32,
    pub metallic: f32,
    pub pbr_maps: Option<Maps<'a>>,
    pub editable: bool,
}

pub struct Image<'a> {
    pub bytes: &'a [u8],
    pub mime: &'static str,
    pub has_alpha: bool,
}

pub fn protected(name: &str) -> bool {
    let name = name.to_lowercase();
    [
        "стекл",
        "зеркал",
        "петл",
        "ручк",
        "винт",
        "крепёж",
        "крепеж",
        "сталь",
        "металл",
    ]
    .iter()
    .any(|needle| name.contains(needle))
        || name.split(|c: char| !c.is_alphanumeric()).any(|word| {
            [
                "glass", "mirror", "metal", "steel", "hinge", "handle", "screw", "hardware",
            ]
            .contains(&word)
        })
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;
    while bytes.get(at) == Some(&0xff) {
        while bytes.get(at) == Some(&0xff) {
            at += 1;
        }
        let marker = *bytes.get(at)?;
        at += 1;
        let length = u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?) as usize;
        if length < 2 || at + length > bytes.len() {
            return None;
        }
        if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) && length >= 8 {
            let h = u16::from_be_bytes(bytes[at + 3..at + 5].try_into().ok()?);
            let w = u16::from_be_bytes(bytes[at + 5..at + 7].try_into().ok()?);
            return Some((u32::from(w), u32::from(h)));
        }
        if [0xd9, 0xda].contains(&marker) {
            return None;
        }
        at += length;
    }
    None
}

fn image(bytes: &[u8]) -> Result<Image<'_>> {
    if bytes.len() > MAX_TEXTURE_BYTES {
        return Err("Встроенная текстура SKP превышает 8 МиБ.");
    }
    let invalid = "Встроенная текстура SKP повреждена или имеет неподдерживаемый формат.";
    let (mime, has_alpha, dimensions) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if bytes.len() < 45
            || bytes.get(12..16) != Some(b"IHDR")
            || bytes.get(bytes.len() - 8..bytes.len() - 4) != Some(b"IEND")
        {
            return Err(invalid);
        }
        let w = u32::from_be_bytes(bytes[16..20].try_into().map_err(|_| invalid)?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().map_err(|_| invalid)?);
        (
            "image/png",
            [4, 6].contains(&bytes[25]) || bytes.windows(4).any(|tag| tag == b"tRNS"),
            (w, h),
        )
    } else if bytes.starts_with(b"\xff\xd8") && bytes.ends_with(b"\xff\xd9") {
        ("image/jpeg", false, jpeg_dimensions(bytes).ok_or(invalid)?)
    } else {
        return Err(invalid);
    };
    if dimensions.0 == 0
        || dimensions.1 == 0
        || dimensions.0 > MAX_TEXTURE_DIMENSION
        || dimensions.1 > MAX_TEXTURE_DIMENSION
    {
        return Err("Размер встроенной текстуры SKP превышает 4096 пикселей.");
    }
    Ok(Image {
        bytes,
        mime,
        has_alpha,
    })
}

pub(crate) fn material_id(slot: u16) -> String {
    format!("skp-material-{slot}")
}

impl<'a> Paint<'a> {
    pub fn from_model(model: &'a Model, slot: u16) -> Result<Self> {
        let mut paint = Self {
            slot,
            id: material_id(slot),
            name: "Материал SketchUp".into(),
            color: [205, 200, 190],
            opacity: 1.,
            texture: None,
            colorized: false,
            applied_size: None,
            roughness: 0.75,
            metallic: 0.,
            pbr_maps: None,
            editable: true,
        };
        if slot == 0 {
            return Ok(paint);
        }
        match model
            .material_of(slot)
            .ok_or("Недопустимая ссылка на материал SKP.")?
        {
            Material::Solid {
                name,
                rgba,
                opacity,
                ..
            } => {
                paint.name = label(name, "Материал SketchUp");
                paint.color = [rgba[0], rgba[1], rgba[2]];
                paint.opacity = *opacity;
            }
            Material::Textured {
                name,
                avg_rgba,
                opacity,
                image_bytes,
                colorized,
                ..
            } => {
                paint.name = label(name, "Текстура SketchUp");
                if let Some([r, g, b, _]) = avg_rgba {
                    paint.color = [*r, *g, *b];
                }
                paint.opacity = *opacity;
                paint.colorized = *colorized;
                paint.texture = Some(image(
                    image_bytes
                        .as_deref()
                        .ok_or("В SKP отсутствуют байты встроенной текстуры.")?,
                )?);
                paint.applied_size = model
                    .applied_size_of(slot)
                    .filter(|(u, v)| u.is_finite() && v.is_finite());
                if paint.applied_size.is_none() {
                    return Err("В SKP не указан раппорт встроенной текстуры.");
                }
            }
        }
        if !paint.opacity.is_finite() || !(0. ..=1.).contains(&paint.opacity) {
            return Err("Некорректная прозрачность материала SKP.");
        }
        if let Some((_, pbr)) = model
            .material_links
            .iter()
            .find(|(key, _)| *key == slot)
            .and_then(|(_, index)| {
                model
                    .features
                    .material_pbr
                    .iter()
                    .find(|(key, _)| key == index)
            })
        {
            if let Some(maps) = Maps::from_material(pbr)? {
                let repeat = pbr.scale.map(|[width, height]| (width, height));
                paint.applied_size = Some(match (paint.applied_size, repeat) {
                    (Some(base), None) => base,
                    (Some(base), Some(repeat)) if base == repeat => base,
                    (Some(_), Some(_)) => {
                        return Err(
                            "Раппорт карт PBR SKP отличается от раппорта основной текстуры.",
                        );
                    }
                    (None, Some((width, height)))
                        if width.is_finite() && height.is_finite() && width > 0. && height > 0. =>
                    {
                        (width, height)
                    }
                    (None, _) => {
                        return Err(
                            "В SKP не указан раппорт физического материала без основной текстуры.",
                        );
                    }
                });
                paint.pbr_maps = Some(maps);
            }
            if pbr.workflow == 1 {
                paint.roughness = pbr.roughness_factor.clamp(0., 1.);
                paint.metallic = pbr.metallic_factor.clamp(0., 1.);
                if !paint.roughness.is_finite() || !paint.metallic.is_finite() {
                    return Err("Некорректные свойства материала SKP.");
                }
            }
        }
        paint.editable = paint.opacity == 1.
            && !protected(&paint.name)
            && paint
                .texture
                .as_ref()
                .is_none_or(|texture| !texture.has_alpha);
        Ok(paint)
    }
}
