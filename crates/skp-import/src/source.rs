use crate::Result;
use skpwright::{
    Container, Diagnostic, LayerFolder, Model, Scene, SceneProperties, detect_container,
};
use std::collections::BTreeSet;

pub const INPUT_LIMIT: usize = 250 * 1024 * 1024;
const DECODED_LIMIT: usize = 512 * 1024 * 1024;
const ZIP_ENTRY_LIMIT: usize = 256 * 1024 * 1024;

pub fn read_bounded(bytes: &[u8]) -> Result<Model> {
    if bytes.len() > INPUT_LIMIT {
        return Err("Размер исходного файла превышает 250 МиБ.");
    }
    let container = detect_container(bytes);
    match container {
        Container::Unknown => return Err("Формат файла не распознан как SKP."),
        Container::Zip => check_zip_budget(bytes)?,
        Container::Stream => {}
    }
    let model = Model::parse(bytes).map_err(|_| "Не удалось прочитать документ SKP.")?;
    check_object_budget(&model)?;
    Ok(model)
}

pub fn decode(bytes: &[u8]) -> Result<Model> {
    let model = read_bounded(bytes)?;
    let container = detect_container(bytes);
    let major = model
        .version
        .trim_matches(['{', '}'])
        .split('.')
        .next()
        .and_then(|value| value.parse::<u32>().ok());
    let supported = match container {
        Container::Stream => matches!(major, Some(3..=8 | 13..=20)),
        Container::Zip => {
            let revision = model.revision.map(|value| value.0);
            // SketchUp открывает контрольный ZIP 26.2 с нулевой служебной ревизией и заголовком 17.
            let known_zero_revision = revision == Some(0)
                && model.version == "{26.2.0}"
                && model.diagnostics.iter().any(|entry| {
                    matches!(
                        entry,
                        Diagnostic::RevisionMismatch {
                            meta: 0,
                            header: 17
                        }
                    )
                })
                && !model
                    .diagnostics
                    .iter()
                    .any(|entry| matches!(entry, Diagnostic::MalformedMeta { .. }));
            matches!(major, Some(21..=27))
                && (matches!(revision, Some(17 | 18)) || known_zero_revision)
        }
        Container::Unknown => false,
    };
    if !supported {
        return Err("Эта версия документа SKP пока не поддерживается.");
    }
    if model.diagnostics.iter().any(|entry| {
        entry.is_desync()
            || matches!(
                entry,
                Diagnostic::HeuristicFraming { .. }
                    | Diagnostic::HeuristicAnchor { .. }
                    | Diagnostic::HeuristicLinkage { .. }
                    | Diagnostic::ContinuousFallback { .. }
                    | Diagnostic::MaterialLinkFallback { .. }
                    | Diagnostic::UnresolvedSharedTexture { .. }
                    | Diagnostic::NewerRevision { .. }
            )
    }) {
        return Err("Структуру или материалы документа SKP не удалось прочитать полностью.");
    }
    Ok(model)
}

fn check_object_budget(model: &Model) -> Result<()> {
    if model.geometry.len() > 8_192
        || model.instances.len()
            + model
                .geometry
                .iter()
                .map(|run| run.images.len())
                .sum::<usize>()
            > 32_768
        || model.materials.len() > 4_096
        || model
            .geometry
            .iter()
            .map(|run| run.mesh.faces.len())
            .sum::<usize>()
            > 500_000
        || model
            .geometry
            .iter()
            .map(|run| run.mesh.vertices.len())
            .sum::<usize>()
            > 1_600_000
    {
        return Err("В документе SKP слишком много объектов для просмотра.");
    }
    Ok(())
}

// Проверяем объявленный объём до распаковки. Парсер Skpwright отдельно
// проверяет сигнатуры, фактическую длину сырья, CRC и корректность записей.
fn check_zip_budget(bytes: &[u8]) -> Result<()> {
    let error = "Некорректная структура архива SKP.";
    let start = bytes
        .get(..bytes.len().min(512))
        .unwrap()
        .windows(4)
        .position(|signature| signature == b"PK\x03\x04")
        .ok_or(error)?;
    let u16_at = |offset| -> Option<usize> {
        Some(u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?) as usize)
    };
    let u32_at = |offset| -> Option<usize> {
        Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?) as usize)
    };
    let lower = bytes.len().saturating_sub(22 + 65_535);
    let end =
        (lower..=bytes.len().saturating_sub(22))
            .rev()
            .find(|&offset| {
                bytes.get(offset..offset + 4) == Some(b"PK\x05\x06")
                    && u16_at(offset + 20).is_some_and(|size| offset + 22 + size == bytes.len())
                    && u32_at(offset + 12).zip(u32_at(offset + 16)).is_some_and(
                        |(size, location)| offset.checked_sub(size + location) == Some(start),
                    )
            })
            .ok_or(error)?;
    let entries = u16_at(end + 10).ok_or(error)?;
    if entries > 8_192 {
        return Err("В архиве SKP слишком много записей.");
    }
    let mut at = start + u32_at(end + 16).ok_or(error)?;
    let mut decoded = 0usize;
    for _ in 0..entries {
        if bytes.get(at..at + 4) != Some(b"PK\x01\x02") || at + 46 > end {
            return Err(error);
        }
        let size = u32_at(at + 24).ok_or(error)?;
        decoded = decoded.saturating_add(size);
        if size > ZIP_ENTRY_LIMIT || decoded > DECODED_LIMIT {
            return Err("Содержимое SKP после распаковки слишком велико.");
        }
        at += 46
            + u16_at(at + 28).ok_or(error)?
            + u16_at(at + 30).ok_or(error)?
            + u16_at(at + 32).ok_or(error)?;
    }
    if at != end {
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod zip_budget_tests {
    use super::check_zip_budget;

    const MIB: u32 = 1024 * 1024;

    fn directory_fixture(sizes: &[u32]) -> Vec<u8> {
        // Проверяем только бюджет каталога. Распаковку и CRC проверяет Skpwright.
        let mut bytes = b"PK\x03\x04".to_vec();
        let directory = bytes.len() as u32;
        for size in sizes {
            let mut entry = [0; 46];
            entry[..4].copy_from_slice(b"PK\x01\x02");
            entry[24..28].copy_from_slice(&size.to_le_bytes());
            bytes.extend_from_slice(&entry);
        }
        let total_entries = (sizes.len() as u16).to_le_bytes();
        let size = (bytes.len() as u32 - directory).to_le_bytes();
        let mut end = [0; 22];
        end[..4].copy_from_slice(b"PK\x05\x06");
        end[8..10].copy_from_slice(&total_entries);
        end[10..12].copy_from_slice(&total_entries);
        end[12..16].copy_from_slice(&size);
        end[16..20].copy_from_slice(&directory.to_le_bytes());
        bytes.extend_from_slice(&end);
        bytes
    }

    #[test]
    fn keeps_separate_limits_for_an_entry_and_the_whole_archive() {
        assert!(check_zip_budget(&directory_fixture(&[256 * MIB, 256 * MIB])).is_ok());
        assert!(check_zip_budget(&directory_fixture(&[256 * MIB + 1])).is_err());
        assert!(check_zip_budget(&directory_fixture(&[256 * MIB, 256 * MIB, 1])).is_err());
    }
}

pub struct Visibility {
    hidden_pids: BTreeSet<u32>,
    layers: BTreeSet<u16>,
    hidden_layers: BTreeSet<u16>,
}

fn saved_section_matches_root(model: &Model, page: &Scene) -> bool {
    let [pid] = page.active_section_planes.as_slice() else {
        return false;
    };
    if *pid == 0
        || !page.saved.has(SceneProperties::ACTIVE_SECTION_PLANES)
        || !page.saved.has(SceneProperties::STYLE_AND_FOG)
    {
        return false;
    }
    let Some(root) = model.geometry.iter().find(|run| run.def_index.is_none()) else {
        return false;
    };
    if root.active_section != Some(*pid)
        || model
            .geometry
            .iter()
            .any(|run| !std::ptr::eq(run, root) && run.active_section.is_some())
    {
        return false;
    }
    let mut planes = root.sections.iter().filter(|plane| plane.pid == *pid);
    if planes.next().is_none_or(|plane| plane.hatch.is_some()) || planes.next().is_some() {
        return false;
    }
    let (Some(current), Some(saved)) = (model.rendering.as_ref(), page.rendering.as_ref()) else {
        return false;
    };
    // Геометрию сечения рассчитывает обычный путь корневой плоскости.
    current.section_cuts()
        && current.section_display == saved.section_display
        && current.section_cut_color == saved.section_cut_color
        && current.section_cut_width == saved.section_cut_width
        && current.section_fill == saved.section_fill
        && (current.section_fill != Some(true)
            || current.section_fill_color == saved.section_fill_color)
        && current.default_section_fill_style == saved.default_section_fill_style
}

impl Visibility {
    pub fn from_model(model: &Model) -> Result<Self> {
        // Резервный проход читает плоскости определения без указателя активной плоскости.
        if model.container == Container::Stream
            && model
                .rendering
                .as_ref()
                .is_none_or(|rendering| rendering.section_cuts())
            && model
                .diagnostics
                .iter()
                .any(|entry| matches!(entry, Diagnostic::WholeFileRefused { .. }))
            && model
                .geometry
                .iter()
                .any(|run| run.def_index.is_some() && !run.sections.is_empty())
        {
            return Err("Не удалось подтвердить активную плоскость вложенного сечения SKP.");
        }
        let active = model
            .selected_scene
            .and_then(|index| model.scenes.get(index));
        if active.is_some_and(|page| {
            !page.active_section_planes.is_empty() && !saved_section_matches_root(model, page)
        }) {
            return Err("Сохраните SKP с отключёнными секущими плоскостями.");
        }
        let hidden_pids = active
            .into_iter()
            .flat_map(|page| page.hidden_entities.iter().copied())
            .collect();
        let mut hidden_indices: BTreeSet<_> = active
            .into_iter()
            .flat_map(|page| page.hidden_layers.iter().copied())
            .collect();
        fn include_folders(
            folders: &[LayerFolder],
            parent_hidden: bool,
            depth: usize,
            hidden_indices: &mut BTreeSet<usize>,
        ) -> Result<()> {
            if depth > 32 {
                return Err("Слои SKP вложены слишком глубоко.");
            }
            for folder in folders {
                let hidden = parent_hidden || folder.hidden;
                if hidden {
                    hidden_indices.extend(folder.layers.iter().copied());
                }
                include_folders(&folder.folders, hidden, depth + 1, hidden_indices)?;
            }
            Ok(())
        }
        include_folders(&model.features.layer_folders, false, 0, &mut hidden_indices)?;
        let mut layers = BTreeSet::from([0]);
        let mut hidden_layers = BTreeSet::new();
        for &(slot, index) in &model.layer_links {
            let layer = model
                .layers
                .get(index)
                .ok_or("Недопустимая ссылка на слой SKP.")?;
            layers.insert(slot);
            if !layer.visible || hidden_indices.contains(&index) {
                hidden_layers.insert(slot);
            }
        }
        Ok(Self {
            hidden_pids,
            layers,
            hidden_layers,
        })
    }

    pub fn visible(&self, hidden: bool, pid: u32, layer: u16) -> Result<bool> {
        if hidden || self.hidden_pids.contains(&pid) {
            return Ok(false);
        }
        if !self.layers.contains(&layer) {
            return Err("Недопустимая ссылка на слой объекта SKP.");
        }
        Ok(!self.hidden_layers.contains(&layer))
    }
}

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod test_support;

#[cfg(test)]
mod saved_scene_tests {
    use super::{Visibility, decode, test_support::fixture};
    use crate::SavedSectionPlane;
    use skpwright::Diagnostic;

    #[test]
    fn restores_confirmed_root_sections_from_six_native_saved_scenes() {
        let mut rejected = Vec::new();
        for (version, file, pid, normal, elevation_mm) in [
            ("2017", "annotation-order.skp", 18788, [0., 0., -1.], 0.),
            ("2017", "feature-pack.skp", 18788, [0., 0., -1.], 0.),
            ("2017", "house-plus.skp", 5384, [0., -1., 0.], 1566.8625),
            ("2026", "annotation-order.skp", 18788, [0., 0., -1.], 0.),
            ("2026", "feature-pack.skp", 18788, [0., 0., -1.], 0.),
            ("2026", "house-plus.skp", 6480, [0., -1., 0.], 1566.8625),
        ] {
            let model = decode(&fixture(version, file)).unwrap();
            let index = model.selected_scene.unwrap();
            let root = model
                .geometry
                .iter()
                .find(|run| run.def_index.is_none())
                .unwrap();
            assert_eq!(model.scenes[index].active_section_planes, [pid]);
            assert_eq!(root.active_section, Some(pid));
            let visibility = match Visibility::from_model(&model) {
                Ok(visibility) => visibility,
                Err(error) => {
                    rejected.push(format!("{version}/{file}: {error}"));
                    continue;
                }
            };
            for &hidden in &model.scenes[index].hidden_entities {
                assert!(!visibility.visible(false, hidden, 0).unwrap());
            }
            let section = SavedSectionPlane::from_run(&model, root, None)
                .unwrap()
                .unwrap();
            assert_eq!(section.normal, normal);
            assert!((section.constant_mm - elevation_mm).abs() < 1e-8);
            assert_eq!(section.line_color, "#000000");
            assert_eq!(section.line_width_px, 3);
        }
        assert!(rejected.is_empty(), "{}", rejected.join("\n"));
    }

    #[test]
    fn rejects_saved_sections_with_different_planes_or_rendering() {
        let mut model = decode(&fixture("2026", "house-plus.skp")).unwrap();
        let index = model.selected_scene.unwrap();
        let original = model.scenes[index].clone();
        model.scenes[index].active_section_planes[0] += 1;
        assert!(Visibility::from_model(&model).is_err());
        model.scenes[index] = original.clone();
        model.scenes[index]
            .rendering
            .as_mut()
            .unwrap()
            .section_cut_width += 1;
        assert!(Visibility::from_model(&model).is_err());
        model.scenes[index] = original.clone();
        model.scenes[index]
            .rendering
            .as_mut()
            .unwrap()
            .section_display &= !2;
        assert!(Visibility::from_model(&model).is_err());
        model.scenes[index] = original;
        model.scenes[index].rendering.as_mut().unwrap().section_fill = Some(true);
        assert!(Visibility::from_model(&model).is_err());
    }

    #[test]
    fn refuses_unknown_group_section_state_after_legacy_fallback() {
        let mut model = decode(&fixture("2017", "section-plane.skp")).unwrap();
        let run = model
            .geometry
            .iter_mut()
            .find(|run| !run.sections.is_empty())
            .unwrap();
        run.def_index = Some(1);
        run.active_section = None;
        model.diagnostics.push(Diagnostic::WholeFileRefused {
            detail: "Контрольное нетипизированное чтение".into(),
        });
        assert!(model.rendering.as_ref().unwrap().section_cuts());
        assert_eq!(
            Visibility::from_model(&model).err(),
            Some("Не удалось подтвердить активную плоскость вложенного сечения SKP.")
        );
        model.rendering.as_mut().unwrap().section_display &= !2;
        assert!(Visibility::from_model(&model).is_ok());
        model.rendering.as_mut().unwrap().section_display |= 2;
        for run in &mut model.geometry {
            run.sections.clear();
        }
        assert!(Visibility::from_model(&model).is_ok());
    }

    #[test]
    fn restores_a_saved_classic_fill_only_when_its_color_matches_the_root() {
        let mut model = decode(&fixture("2026", "house-plus.skp")).unwrap();
        let index = model.selected_scene.unwrap();
        let fill = Some([38, 171, 89, 255]);
        for rendering in [
            model.rendering.as_mut().unwrap(),
            model.scenes[index].rendering.as_mut().unwrap(),
        ] {
            rendering.section_fill = Some(true);
            rendering.section_fill_color = fill;
        }
        assert!(Visibility::from_model(&model).is_ok());

        let saved = model.scenes[index].rendering.as_mut().unwrap();
        saved.section_fill_color = Some([254, 220, 186, 255]);
        assert!(Visibility::from_model(&model).is_err());

        model.rendering.as_mut().unwrap().section_fill = Some(false);
        model.scenes[index].rendering.as_mut().unwrap().section_fill = Some(false);
        assert!(Visibility::from_model(&model).is_ok());
    }

    #[test]
    fn rejects_active_section_with_unhandled_hatch_settings() {
        let mut model = decode(&fixture("2026", "section-plane.skp")).unwrap();
        let rendering = model.rendering.as_mut().unwrap();
        rendering.section_fill = Some(true);
        rendering.section_fill_color = Some([38, 171, 89, 255]);
        model.features.render_hatch = Some(skpwright::RenderHatch {
            pat_name: "pattern.pat".into(),
            ..Default::default()
        });
        let root = model
            .geometry
            .iter()
            .find(|run| run.def_index.is_none())
            .unwrap();
        assert_eq!(
            SavedSectionPlane::from_run(&model, root, None).err(),
            Some("Расширенные настройки заливки сечения SKP пока не поддерживаются."),
        );
    }

    #[test]
    fn rejects_filled_root_sections_without_an_opaque_saved_color() {
        // Запись SKP с отсутствующим цветом сама подставляет значение по умолчанию.
        let mut model = decode(&fixture("2026", "section-plane.skp")).unwrap();
        model.rendering.as_mut().unwrap().section_fill = Some(true);
        let root = model
            .geometry
            .iter()
            .find(|run| run.def_index.is_none())
            .unwrap();
        for (color, message) in [
            (None, "В SKP не удалось прочитать цвет заливки сечения."),
            (
                Some([38, 171, 89, 128]),
                "Прозрачная заливка сечения SKP пока не поддерживается.",
            ),
        ] {
            model.rendering.as_mut().unwrap().section_fill_color = color;
            assert_eq!(
                SavedSectionPlane::from_run(&model, root, None).err(),
                Some(message)
            );
        }
    }
}
