import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import sharp from 'sharp';
import { canonicalHash } from '@bazis/contracts';
import { checkApproval, checkFileRequirements, checkImportedRevision, generateApproval, importApprovalRecipe, resizeApprovalRecipe } from './approval3d-ai.js';
import { isRoundCase } from '../../../../scripts/approval3d/round-case.mjs';
import { roundDrawerCommand } from './approval3d-ai-round.js';
import { dimensionCommand } from './approval3d-ai-revision.js';
import { drawerProfiles, type Recipe } from './approval3d-ai-recipe.js';
import { changeDrawerBoxes, drawerBoxNote, parseDrawerBoxCommand } from './approval3d-drawer-box.js';
import { checkImportLimits } from './approval3d-ai-limits.js';
import { approvalModelLimits } from './approval3d-model-capabilities.js';
import { parseApprovalProfileId, parseApprovalReasoningEffort } from './approval3d-model-profiles.js';
import type { ApprovalModels } from './approval3d-model-runtime.js';
import { deskSupportInstruction, supportDescription } from './approval3d-support-input.js';
import { hasSectionAxes, normalizeSectionWidth, requireSectionWidth, sectionInstruction, sectionWidthFromText } from './approval3d-section.js';
import { assembleCarcass, recipeThickness } from './approval3d-carcass.js';
import {
  actualMeasurements, carcassInstruction, checkRequirementText, LayoutMismatch, mergeRequirements, parseRequirements, requirementNote,
} from './approval3d-requirements.js';
import type { Approval3dStore, ApprovalImage } from './approval3d-store.js';
import { registerApproval3dSketchRoutes } from './approval3d-sketch-routes.js';
import { registerApproval3dMakerRoutes } from './approval3d-maker-routes.js';
import { registerApproval3dKnowledgeRoutes } from './approval3d-knowledge-routes.js';
import { bindKnowledge } from './approval3d-knowledge-binding.js';
import { createApprovalExportGate } from './approval3d-export-gate.js';
import type { WebOptions } from './config.js';
import { digest } from './storage.js';
import { WebError } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

const caseRecipe = (value: unknown) =>
  !!value && typeof value === 'object' && 'kind' in value && value.kind === 'case';

const turnFields = new Set([
  'instruction', 'importSpec', 'importRecipe', 'images', 'projectId', 'baseRevisionId', 'quick', 'requirements', 'profileId', 'reasoningEffort',
]);
const maxImages = 4;
const maxImageBytes = 5 * 1024 * 1024;
const invalidPhoto = () => new WebError(400, 'Прикрепите исправное статичное фото JPEG, PNG или WebP до 40 Мп.');
const largePhoto = () => new WebError(413, 'Размер каждого изображения не должен превышать 5 МиБ.');

function checkUploadedModel(value: unknown) {
  checkImportLimits(value);
  if (value && typeof value === 'object' && Object.hasOwn(value, 'knowledge'))
    throw new WebError(422, 'Уберите служебные данные об образцах из файла изделия или рецепта.');
  // Парсер spec пропускает неизвестные поля. Выбор модели относится только к самому заданию.
  if (value && typeof value === 'object' &&
      ['profileId', 'inference', 'reasoningEffort', 'reasoning_effort'].some(key => Object.hasOwn(value, key)))
    throw new WebError(422, 'Уберите данные о модели ИИ из файла изделия или рецепта.');
}

function matchesFormat(bytes: Buffer, mime: string) {
  if (mime === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  return mime === 'image/webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
}

function references(input: unknown): ApprovalImage[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > maxImages) throw new WebError(400, 'Прикрепите до четырёх изображений.');
  return input.map((image: { name?: unknown; mime?: unknown; data?: unknown }) => {
    const name = stringValue(image?.name, 'имя изображения', 255).split(/[\\/]/u).at(-1)!;
    const mime = stringValue(image?.mime, 'формат изображения', 20);
    if (!name || /[\u0000-\u001f]/u.test(name) || typeof image.data !== 'string') throw invalidPhoto();
    if (image.data.length > 4 * Math.ceil(maxImageBytes / 3)) throw largePhoto();
    const bytes = Buffer.from(image.data, 'base64');
    if (bytes.length > maxImageBytes) throw largePhoto();
    if (!matchesFormat(bytes, mime) || bytes.toString('base64') !== image.data) throw invalidPhoto();
    return { name, mime, bytes };
  });
}

async function decodePhoto({ name, mime, bytes }: ApprovalImage): Promise<ApprovalImage> {
  // Полное декодирование обнаруживает битые данные, повторное кодирование удаляет EXIF.
  try {
    const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'warning' });
    const { format, pages } = await image.metadata();
    if ('image/' + format !== mime || (pages ?? 1) !== 1) throw invalidPhoto();
    const frame = image.rotate().resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true });
    if (format === 'jpeg') frame.jpeg({ quality: 92 });
    if (format === 'webp') frame.webp({ quality: 92 });
    const clean = await frame.toBuffer();
    if (clean.length > maxImageBytes) throw largePhoto();
    return { name, mime, bytes: clean };
  } catch (error) {
    throw error instanceof WebError ? error : invalidPhoto();
  }
}

export function registerApproval3dRoutes(
  app: FastifyInstance,
  store: Approval3dStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  invoke: WebOptions['callPlannerModel'],
  exportB3d: WebOptions['runtime']['exportB3d'],
  claimExport = createApprovalExportGate(),
  models?: ApprovalModels,
  knowledge?: WebOptions['knowledge'],
) {
  registerApproval3dSketchRoutes(app, store, requireOwner, exportB3d, claimExport);
  registerApproval3dKnowledgeRoutes(app, requireOwner, knowledge);
  registerApproval3dMakerRoutes(app, requireOwner, knowledge);

  app.get('/approval3d/models', async request => {
    const owner = await requireOwner(request);
    return { profiles: models?.list(owner) ?? [] };
  });

  app.get('/approval3d/model-limits', async request => {
    const owner = await requireOwner(request);
    const ids = models?.list(owner).map(profile => profile.id) ?? [];
    const items = await approvalModelLimits(ids);
    if (ids.length && await requireOwner(request) !== owner) throw new WebError(403, 'Доступ к моделям изменился.');
    return { version: 1, items };
  });

  app.get('/approval3d/projects', async request => ({ projects: await store.list(await requireOwner(request)) }));

  app.get<{ Params: { id: string }; Querystring: { revisionId?: string } }>('/approval3d/projects/:id', async request => {
    const owner = await requireOwner(request);
    const projectId = id(request.params.id, 'Проект не найден.');
    const revisionId = request.query.revisionId;
    const project = await store.read(owner, projectId,
      revisionId === undefined ? undefined : id(revisionId, 'Редакция не найдена.'));
    if (project.revision?.knowledge && await requireOwner(request) !== owner) throw new WebError(403, 'Доступ к проекту изменился.');
    return { project };
  });

  app.post<{ Body: Record<string, unknown> }>('/approval3d/turn', { bodyLimit: 28 * 1024 * 1024 }, async request => {
    const owner = await requireOwner(request);
    const key = requestKey(request);
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(field => !turnFields.has(field)))
      throw new WebError(400, 'Проверьте поля задания для 3D-модели.');
    const { instruction, importSpec, importRecipe, projectId, baseRevisionId, quick } = body;
    const selected = parseApprovalProfileId(body.profileId);
    const reasoningEffort = parseApprovalReasoningEffort(body.reasoningEffort, selected);
    const form = parseRequirements(body.requirements);
    if (quick !== undefined && typeof quick !== 'boolean') throw new WebError(400, 'Проверьте режим быстрого черновика.');
    const base = projectId === undefined && baseRevisionId === undefined ? undefined : {
      projectId: id(stringValue(projectId, 'проект', 36), 'Проект не найден.'),
      revisionId: id(stringValue(baseRevisionId, 'редакцию', 36), 'Редакция не найдена.'),
    };
    const added = references(body.images);
    if (importRecipe !== undefined) {
      if (base || added.length || importSpec !== undefined)
        throw new WebError(400, 'Загрузите один рецепт для нового изделия без фото и других моделей.');
      checkUploadedModel(importRecipe);
    } else if (importSpec !== undefined) checkUploadedModel(importSpec);
    else if (!base && !added.length) throw new WebError(400, 'Для первого задания прикрепите фото, spec.json или recipe.json.');
    const fallback = importRecipe !== undefined ? 'Импорт рецепта' : importSpec !== undefined ? 'Импорт модели'
      : added.length ? 'Создать черновик по фото' : undefined;
    const formOnly = base && !fallback && form && Object.keys(form).length > 0;
    const note = (instruction === '' || instruction === undefined) && (fallback || formOnly)
      ? fallback ?? '' : stringValue(instruction, 'задание', 8_000);
    const boxCommand = parseDrawerBoxCommand(note);
    const editBox = boxCommand ?? form?.drawerBox;
    const importedBox = (importRecipe as Recipe | undefined)?.drawerBox;
    if (boxCommand && form?.drawerBox && !isDeepStrictEqual(boxCommand, form.drawerBox))
      throw new WebError(422, 'Замеры коробов в сообщении и форме различаются. Уточните конструкцию всех ящиков.');
    if (importSpec !== undefined && (drawerProfiles(importSpec).some(value => value !== undefined)
        || importSpec && typeof importSpec === 'object' && Object.hasOwn(importSpec, 'drawerBox')))
      throw new WebError(422, 'Для загрузки замеров ящиков нужен рецепт изделия с полем drawerBox.');
    if (editBox && !base && !isDeepStrictEqual(editBox, importedBox))
      throw new WebError(422, 'Сначала создайте черновик с ящиками или загрузите рецепт с теми же замерами коробов.');
    if (editBox && (added.length || importSpec !== undefined || instruction && !boxCommand))
      throw new WebError(422, 'Измените короба всех ящиков отдельным заданием без других правок и фото.');
    const section = sectionInstruction(boxCommand ? '' : note, form?.sectionAxes);
    const { thicknessMm } = carcassInstruction(section.instruction, form?.carcassThicknessMm);
    const hash = canonicalHash({
      base, note, importSpec, ...(importRecipe !== undefined && { importRecipe }), ...(quick !== undefined && { quick }),
      ...(selected && { profileId: selected }),
      ...(reasoningEffort && { reasoningEffort }),
      ...(form && { requirements: form }),
      images: added.map(({ name, mime, bytes }) => ({ name, mime, hash: digest(bytes) })),
    });
    const verifyOwner = async () => {
      if (await requireOwner(request) !== owner) throw new WebError(403, 'Доступ к проекту изменился.');
    };
    const project = await store.turn(owner, key, hash, async revisionId => {
      const source = base && await store.source(owner, base);
      if (source?.requirements?.drawerBox && (added.length || importSpec !== undefined))
        throw new WebError(422, 'При замене модели нельзя подтвердить сохранённую конструкцию коробов. Создайте новый проект.');
      const samples = knowledge && bindKnowledge(owner, knowledge);
      const previousProfile = source?.inference?.profileId;
      const turn = revisionId ? models?.bind({
        owner, key, revisionId, selected, reasoningEffort, previous: previousProfile, previousReasoningEffort: source?.reasoningEffort,
        imported: importSpec !== undefined || importRecipe !== undefined,
        fallback: invoke, beforeCall: async () => {
          await verifyOwner();
          samples?.beforeCall();
        },
      }) : undefined;
      if (!turn && (models || selected || previousProfile)) throw new WebError(403, 'Выбранная модель недоступна.');
      const instructionText = normalizeSectionWidth(section.instruction, source?.scene);
      const roundEdit = source && isRoundCase(source.recipe) && importSpec === undefined;
      const command = roundEdit ? { instruction: instructionText, deskSupport: undefined }
        : deskSupportInstruction(instructionText, form?.deskSupport, source?.deskSupport);
      const changedAxes = section.sectionAxes?.filter(row =>
        !source?.requirements?.sectionAxes?.some(saved => isDeepStrictEqual(row, saved)));
      const previous = source?.requirements?.deskSupport;
      const choice = command.deskSupport ?? form?.deskSupport;
      const changeSupport = !!choice && (choice.kind !== previous?.kind || !!choice.side && choice.side !== previous.side);
      // При повторной отправке старой формы явная команда меняет общий габарит.
      // Если сотрудник изменил и поле, ниже сверяем оба новых значения.
      const edit = source && !added.length && importSpec === undefined
        ? dimensionCommand(command.instruction, source.scene, !source.recipe, source.recipe) : undefined;
      const dimensions = edit?.sizes;
      const drawers = source && isRoundCase(source.recipe) && !added.length && importSpec === undefined
        ? roundDrawerCommand(command.instruction, source.scene) : undefined;
      if (drawers !== undefined && form?.drawers !== undefined && form.drawers !== source?.requirements?.drawers && drawers !== form.drawers)
        throw new WebError(422, 'Число ящиков в сообщении и форме различается. Уточните итоговое число ящиков.');
      for (const axis of ['width', 'height', 'depth'] as const) {
        const field = form?.[axis];
        if (dimensions?.[axis] !== undefined && field !== undefined &&
            field !== source?.requirements?.[axis] && field !== dimensions[axis])
          throw new WebError(422, 'Замеры в тексте и параметрах расходятся.');
      }
      const width = sectionWidthFromText(command.instruction);
      const changedRequirements = form || dimensions || drawers !== undefined || changedAxes?.length || thicknessMm !== undefined || choice ? {
        ...form, ...dimensions, ...(drawers !== undefined && { drawers }), ...(thicknessMm !== undefined && { carcassThicknessMm: thicknessMm }),
      } : undefined;
      if (changedRequirements) {
        if (changedAxes?.length) changedRequirements.sectionAxes = changedAxes;
        else delete changedRequirements.sectionAxes;
        if (changeSupport) changedRequirements.deskSupport = choice;
        else delete changedRequirements.deskSupport;
      }
      const drawerBox = editBox ?? importedBox;
      const requirements = mergeRequirements(source?.requirements, drawerBox ? { ...changedRequirements, drawerBox } : changedRequirements);
      if (editBox && source && !isDeepStrictEqual(requirements, { ...source.requirements, drawerBox: editBox }))
        throw new WebError(422, 'Измените короба всех ящиков отдельно от других параметров изделия.');
      if (requirements?.sectionAxes) requireSectionWidth(requirements, source?.requirements, command.instruction);
      if (importSpec !== undefined && hasSectionAxes(source?.recipe, requirements) ||
          source && !source.recipe && requirements?.sectionAxes)
        throw new WebError(422, 'Оси секций можно задать по рецепту шкафа или комода. Произвольная схема деталей не поддерживает эту правку.');
      const moving = !!command.deskSupport && /^перенеси тумбу (?:налево|направо)/iu.test(command.instruction)
        && source?.deskSupport?.status === 'confirmed';
      if (moving && !isDeepStrictEqual({ ...requirements, deskSupport: previous }, source.requirements))
        throw new WebError(422, 'Сначала перенесите тумбу и опору. Другие параметры измените отдельным заданием.');
      const saved = recipeThickness(source?.recipe);
      const requested = requirements?.carcassThicknessMm ?? saved;
      // Прежнюю схему без рецепта можно просматривать и без доказанного
      // замера. До первого пересчёта сверяем всю исходную сцену с файлом.
      if (source && !source.recipe && requested !== undefined
          && !isDeepStrictEqual(checkApproval(source.spec).scene, source.scene))
        throw new WebError(422, 'Сохранённая сцена расходится с исходной схемой. Сверьте детали и габариты перед изменением толщины корпуса.');
      const compactDraft = !source && added.length > 0 && importSpec === undefined && importRecipe === undefined
        && (quick ?? process.env.PERO_APPROVAL3D_COMPACT === '1');
      // Свободное редактирование сверит замеры с результатом операции. Ввод
      // может одновременно менять прежний замер и конструкцию изделия.
      if (!roundEdit || added.length || edit || drawers !== undefined)
        checkRequirementText(command.instruction, requirements, source?.scene, compactDraft);
      const incoming: ApprovalImage[] = [];
      for (const image of added) {
        const decoded = await decodePhoto(image);
        // Некоторые клиенты повторно передают сохранённый снимок при выборе опоры.
        if ((choice || section.sectionAxes) && source?.images.some(old => old.bytes.equals(image.bytes) || old.bytes.equals(decoded.bytes))) continue;
        incoming.push(decoded);
      }
      const text = source && !incoming.length && added.length && !instruction ? '' : command.instruction;
      // Точную команду сверяем со всей формой при пересчёте. Приписанный текст о
      // числе ящиков превратил бы конфликт параметров в новое задание для ИИ.
      const task = source && changedRequirements && !edit?.keepRest ? requirementNote(changedRequirements, source.scene, text) : text;
      // Форма присылает уже подтверждённые поля вместе с новой командой.
      // Повтор замеров не должен подменять задание на изменение конструкции.
      const newThickness = changedRequirements?.carcassThicknessMm !== undefined
        && changedRequirements.carcassThicknessMm !== (source?.requirements?.carcassThicknessMm ?? saved);
      const actual = source && !text && !incoming.length && actualMeasurements(source.scene);
      const resize = actual && changedRequirements && (changedAxes?.length || newThickness || (['width', 'height', 'depth'] as const).some(key =>
        changedRequirements[key] !== undefined && (!task || Math.abs(changedRequirements[key] - actual[key]) > 0.001)));
      const images = [...(source?.images ?? []), ...incoming].slice(-maxImages);
      const previousFlushPedestal = source?.deskSupport && source.images.length && base && !incoming.length && importSpec === undefined
        && (edit || !text) && changedRequirements?.height !== undefined && changedRequirements.height !== source.scene.size[1]
        ? await store.previousFlushPedestal(owner, base, source) : undefined;
      let model: Awaited<ReturnType<typeof generateApproval>>;
      if (importRecipe !== undefined) {
        model = importApprovalRecipe(importRecipe, task, requirements);
      } else if (editBox && source && requirements) {
        model = changeDrawerBoxes(source, requirements);
      } else if (importSpec !== undefined) {
        if (source && requested !== undefined) {
          assembleCarcass(source, requested);
          if (saved !== undefined && requirements?.carcassThicknessMm === undefined)
            throw new WebError(422, 'Подтвердите толщину корпуса в форме перед заменой сохранённого рецепта файлом модели.');
        }
        model = checkImportedRevision(source?.spec, checkApproval(importSpec), task, requirements, changedRequirements);
      } else if (!changeSupport && source?.recipe && resize && requirements) {
        model = resizeApprovalRecipe(source.spec, source.recipe, requirements, undefined, previousFlushPedestal);
      } else if (!changeSupport && !task && source && !newThickness) {
        try {
          model = { ...checkFileRequirements(checkApproval(source.spec), requirements, undefined, source.recipe), recipe: source.recipe };
        } catch (error) {
          if (error instanceof LayoutMismatch)
            throw new WebError(422, error.message + '\nУточните в чате, какие секции изменить.');
          throw error;
        }
      } else {
        model = await generateApproval({
          knowledge: samples,
          instruction: !changeSupport && resize && changedRequirements?.carcassThicknessMm !== undefined ? '' : task,
          ...(moving && { previousDeskSupport: source.deskSupport }),
          previous: source?.spec, previousFlushPedestal, signal: AbortSignal.timeout(300_000),
          invoke: turn ? async call => {
            const reply = await turn.invoke(call);
            await verifyOwner();
            return reply;
          } : invoke,
          recipe: source?.recipe, hasNewImages: incoming.length > 0,
          compact: quick, requirements, changedRequirements, previousRequirements: source?.requirements,
          explicitProfile: !!selected,
          profile: !selected && quick === true ? { model: 'glm-5.3-flash', effort: 'low' } : undefined,
          images: images.map(({ name, mime, bytes }) => ({ name, mime, data: bytes.toString('base64') })),
        });
      }
      if (requested !== undefined || recipeThickness(model.recipe) !== undefined) assembleCarcass(model, requested);
      // Запоминаем только введённое сотрудником значение после сверки построенного габарита.
      const measured = width !== undefined && requirements?.width === undefined &&
        caseRecipe(model.recipe) &&
        model.scene.dimensionSources.width === 'confirmed' && model.scene.size[0] === width;
      await verifyOwner();
      return {
        note: instruction ? note : editBox && source ? drawerBoxNote : changeSupport ? supportDescription(choice) : note || task || 'Подтверждение параметров модели',
        model, images, inference: turn?.inference(), reasoningEffort: turn?.reasoningEffort(), knowledge: samples?.selection(),
        requirements: model.editRequirements ?? (measured ? { ...requirements, width } : requirements),
        base: base && source ? { ...base, scene: source.scene } : undefined,
        quick: quick === true && importSpec === undefined && importRecipe === undefined,
      };
    }, !!selected);
    if (project.revision?.knowledge) await verifyOwner();
    return { project };
  });
}
