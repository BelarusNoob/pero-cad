use crate::{
    Result,
    material::{MAX_TEXTURE_BYTES, MAX_TEXTURE_DIMENSION, TEXTURE_BUDGET_ERROR},
};
use png::{BitDepth, ColorType};
use skpwright::{PbrMaterial, PbrTexture};
use std::{
    borrow::Cow,
    io::{self, Cursor, Write},
};

const INVALID_PNG: &str = "Карта PBR SKP повреждена или имеет неподдерживаемый формат PNG.";

pub(crate) struct Maps<'a> {
    metallic: Option<&'a [u8]>,
    roughness: Option<&'a [u8]>,
    pub normal: Option<&'a [u8]>,
    pub occlusion: Option<&'a [u8]>,
    pub normal_scale: f32,
    pub occlusion_strength: f32,
    invert_roughness: bool,
    directx: bool,
}

impl<'a> Maps<'a> {
    pub fn from_material(source: &'a PbrMaterial) -> Result<Option<Self>> {
        fn enabled(enabled: bool, texture: &Option<PbrTexture>) -> Option<&PbrTexture> {
            texture.as_ref().filter(|_| enabled)
        }

        let metallic = enabled(source.enable_metalness, &source.metallic);
        let roughness = enabled(source.enable_roughness, &source.roughness);
        let normal = enabled(source.enable_normal, &source.normal);
        let occlusion = enabled(source.enable_occlusion, &source.occlusion);
        let active = [metallic, roughness, normal, occlusion];
        if active.iter().all(Option::is_none) {
            return Ok(None);
        }
        if source.malformed
            || source.workflow != 1
            || source.base_color_factor != u32::MAX
            || !source.other_pbr_attrs.is_empty()
            || !source.other_elements.is_empty()
            || active
                .iter()
                .flatten()
                .any(|map| !map.other_attrs.is_empty())
            || !(0. ..=1.).contains(&source.roughness_factor)
            || !(0. ..=1.).contains(&source.metallic_factor)
            || normal.is_some()
                && (!matches!(source.normal_map_style, 0 | 1)
                    || !source.normal_scale.is_finite()
                    || source.normal_scale < 0.)
            || occlusion.is_some() && !(0. ..=1.).contains(&source.occlusion_strength)
        {
            return Err("Неподдерживаемые параметры физического материала SKP.");
        }
        Ok(Some(Self {
            metallic: metallic.map(|map| map.png.as_slice()),
            roughness: roughness.map(|map| map.png.as_slice()),
            normal: normal.map(|map| map.png.as_slice()),
            occlusion: occlusion.map(|map| map.png.as_slice()),
            normal_scale: source.normal_scale,
            occlusion_strength: source.occlusion_strength,
            invert_roughness: source.roughness_texture_invert,
            directx: source.normal_map_style == 1,
        }))
    }

    pub fn has_metallic_roughness(&self) -> bool {
        self.metallic.is_some() || self.roughness.is_some()
    }

    pub fn metallic_roughness(&self, clamp: bool, remaining: usize) -> Result<Vec<u8>> {
        let decode_gray = |source| decode(source, ColorType::Grayscale);
        let metallic = self.metallic.map(decode_gray).transpose()?;
        let roughness = self.roughness.map(decode_gray).transpose()?;
        let sources = metallic.iter().chain(roughness.iter());
        let width = sources
            .clone()
            .map(|pixels| pixels.width)
            .max()
            .unwrap_or(1);
        let height = sources.map(|pixels| pixels.height).max().unwrap_or(1);
        let metallic = metallic.map(|image| GrayMap::new(image, width, height, clamp));
        let roughness = roughness.map(|image| GrayMap::new(image, width, height, clamp));
        encode_rgb(width, height, remaining, |y, row| {
            for (x, pixel) in row.chunks_exact_mut(3).enumerate() {
                let roughness = roughness.as_ref().map_or(255, |gray| {
                    let value = gray.at(x, y);
                    if self.invert_roughness {
                        255 - value
                    } else {
                        value
                    }
                });
                let metallic = metallic.as_ref().map_or(255, |gray| gray.at(x, y));
                pixel.copy_from_slice(&[255, roughness, metallic]);
            }
        })
    }

    pub fn normal_image(&self, source: &'a [u8], remaining: usize) -> Result<Cow<'a, [u8]>> {
        let Pixels {
            width,
            height,
            bytes,
        } = decode(source, ColorType::Rgb)?;
        if !self.directx {
            return Ok(Cow::Borrowed(source));
        }
        let stride = width * 3;
        encode_rgb(width, height, remaining, |y, row| {
            row.copy_from_slice(&bytes[y * stride..(y + 1) * stride]);
            for pixel in row.chunks_exact_mut(3) {
                pixel[1] = 255 - pixel[1];
            }
        })
        .map(Cow::Owned)
    }

    pub fn occlusion_image(source: &'a [u8]) -> Result<Cow<'a, [u8]>> {
        decode(source, ColorType::Grayscale)?;
        Ok(Cow::Borrowed(source))
    }
}

struct Pixels {
    width: usize,
    height: usize,
    bytes: Vec<u8>,
}

fn decode(source: &[u8], color: ColorType) -> Result<Pixels> {
    if source.len() > MAX_TEXTURE_BYTES {
        return Err("Встроенная карта PBR SKP превышает 8 МиБ.");
    }
    let mut decoder = png::Decoder::new_with_limits(
        Cursor::new(source),
        png::Limits {
            bytes: MAX_TEXTURE_BYTES,
        },
    );
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let header = decoder.read_header_info().map_err(|_| INVALID_PNG)?;
    if header.color_type != color || header.bit_depth != BitDepth::Eight {
        return Err(INVALID_PNG);
    }
    if !(1..=MAX_TEXTURE_DIMENSION).contains(&header.width)
        || !(1..=MAX_TEXTURE_DIMENSION).contains(&header.height)
    {
        return Err("Размер карты PBR SKP превышает 4096 пикселей.");
    }
    let (width, height) = (header.width as usize, header.height as usize);
    let mut reader = decoder.read_info().map_err(|_| INVALID_PNG)?;
    if reader.info().animation_control.is_some() || reader.info().trns.is_some() {
        return Err(INVALID_PNG);
    }
    // Предварительно ограниченные размеры позволяют выделить только нужный размер кадра.
    let mut bytes = vec![0; width * height * color.samples()];
    reader.next_frame(&mut bytes).map_err(|_| INVALID_PNG)?;
    reader.finish().map_err(|_| INVALID_PNG)?;
    Ok(Pixels {
        width,
        height,
        bytes,
    })
}

struct Tap {
    first: usize,
    second: usize,
    fraction: f64,
}

fn resampling_axis(source: usize, target: usize, clamp: bool) -> Vec<Tap> {
    let bound = |index: i32| {
        if clamp {
            index.clamp(0, source as i32 - 1) as usize
        } else {
            index.rem_euclid(source as i32) as usize
        }
    };
    (0..target)
        .map(|target_index| {
            let position = (target_index as f64 + 0.5) * source as f64 / target as f64 - 0.5;
            let first = position.floor() as i32;
            Tap {
                first: bound(first),
                second: bound(first + 1),
                fraction: position - f64::from(first),
            }
        })
        .collect()
}

struct GrayMap {
    image: Pixels,
    x: Vec<Tap>,
    y: Vec<Tap>,
}

impl GrayMap {
    fn new(image: Pixels, width: usize, height: usize, clamp: bool) -> Self {
        let x = resampling_axis(image.width, width, clamp);
        let y = resampling_axis(image.height, height, clamp);
        Self { image, x, y }
    }

    fn at(&self, x: usize, y: usize) -> u8 {
        let (x, y) = (&self.x[x], &self.y[y]);
        let at = |col, row| f64::from(self.image.bytes[row * self.image.width + col]);
        let lerp = |a: f64, b: f64, t| a + (b - a) * t;
        let above = lerp(at(x.first, y.first), at(x.second, y.first), x.fraction);
        let below = lerp(at(x.first, y.second), at(x.second, y.second), x.fraction);
        lerp(above, below, y.fraction).round() as u8
    }
}

struct PngBuffer {
    bytes: Vec<u8>,
    remaining: usize,
}

impl Write for PngBuffer {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > self.remaining {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.bytes.extend_from_slice(data);
        self.remaining -= data.len();
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode_rgb(
    width: usize,
    height: usize,
    remaining: usize,
    mut fill: impl FnMut(usize, &mut [u8]),
) -> Result<Vec<u8>> {
    let mut output = PngBuffer {
        bytes: Vec::new(),
        remaining,
    };
    let mut write = || -> std::result::Result<(), png::EncodingError> {
        let mut encoder = png::Encoder::new(&mut output, width as u32, height as u32);
        encoder.set_color(ColorType::Rgb);
        encoder.set_depth(BitDepth::Eight);
        let mut writer = encoder.write_header()?;
        let mut stream = writer.stream_writer()?;
        let mut row = vec![0; width * 3];
        for y in 0..height {
            fill(y, &mut row);
            stream.write_all(&row)?;
        }
        stream.finish()?;
        writer.finish()
    };
    write().map_err(|error| match error {
        png::EncodingError::IoError(error) if error.kind() == io::ErrorKind::FileTooLarge => {
            TEXTURE_BUDGET_ERROR
        }
        _ => "Не удалось упаковать карту PBR SKP.",
    })?;
    Ok(output.bytes)
}
