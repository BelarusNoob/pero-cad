import { z } from 'zod';
import { editExisting, editObjectsToolSchema } from './edit-plan.js';
import { isProviderError, isProviderInputLimit, isProviderOutputLimit } from './model-limit.js';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { explicitlyTargetedImages, imageContent, notesText, userBrief, type SourceNote } from './reference-context.js';
import { makeReviewImage } from './reference-preview.js';
import { referencesFitInline } from './reference-budget.js';
import { compileScene } from './scene.js';
import type { Scene } from './spec.js';

type Proposal = Extract<WebTurnResult, { kind: 'propose' }>;
type Detail = { image: number; bytes: Buffer };
export type AppearanceComparison = { kind: 'matched' } | { kind: 'different'; observation: string };
type Options = { detail?: Detail; validate?: (proposal: Proposal) => Proposal; existing?: 'whole-product' | 'verify-only';
  publishedGlb?: Buffer; targetImages?: number[]; observations?: string;
  onComparison?: (result: AppearanceComparison) => void };
const visualSource = '(?:фото(?:графи\\p{L}*)?|сним(?:ок|к\\p{L}*)|изображени\\p{L}*|картинк\\p{L}*|рендер\\p{L}*|визуализаци\\p{L}*|референс\\p{L}*)';
const sameAppearance = new RegExp(`(?:как\\s+на|точно\\s+по|(?:повтори|воссоздай|исправь|сделай)\\p{L}*[^.?!;\\n]{0,55}\\s+по)\\s+(?:(?:этом|этому|этой|данн\\p{L}*|нов\\p{L}*|свеж\\p{L}*|приложенн\\p{L}*|целев\\p{L}*|\\d+[-–]?(?:м|му|ом))\\s+){0,2}${visualSource}`, 'iu');
const targetDesignation = new RegExp(`целев\\p{L}*\\s+${visualSource}|(?:внешн\\p{L}*\\s+вид|отделк\\p{L}*|цвет\\s+фасад\\p{L}*)[^.?!;\\n]{0,45}\\s+(?:по|с|как\\s+на)\\s+(?:этому\\s+)?${visualSource}`, 'iu');

const referenced = new RegExp(visualSource, 'iu');
const parts = /ручк|рукоят|фасад|створк|полк|ящик|кромк|светильн|подсвет|петл|контур|торец|боковин|креплен|присадк|скруглен|радиус|карман|ниш|крюч|фрезер|выемк|подоконн|материал|отделк|текстур|цвет|столешниц|габарит|длин|ширин|высот|глубин/iu;

/** A request to repair the entire visible object, or a complaint that a product in the assembly is missing. */
export function requestsReferenceRepair(text: string): boolean {
  const clean = text.toLocaleLowerCase('ru').replaceAll('ё', 'е');
  if (/(?<!\p{L})(?:только|исключительно|кроме|за исключением)(?!\p{L})/u.test(clean)) return false;
  if (/(?:сделай|создай|спроектируй|построй)\p{L}*\s+(?:совершенно\s+)?(?:нов\p{L}+|друг\p{L}+)\s/u.test(clean)) return false;
  const clauses = clean.split(/[.?!\n]+/u);
  const missingProduct = /(?:^|[^\p{L}])(?:стол(?:а|ешниц\p{L}*)?|опор\p{L}*|тумб\p{L}*|шкаф\p{L}*|корпус\p{L}*|секци\p{L}*)\s+(?:в\s+(?:текущ\p{L}*\s+)?модели\s+)?(?:вообще\s+|совсем\s+)?(?:нет|отсутств\p{L}*)/u;
  if (clauses.some(clause => missingProduct.test(clause) && (referenced.test(clean) || /в\s+модели/u.test(clause)))) return true;
  if (!referenced.test(clean)) return false;
  return clauses.some(clause => {
    if (parts.test(clause) || !referenced.test(clause)) return false;
    return /исправ|отредактир|сверь|сопостав|передел|пересобер|приведи|подгони|не\s+похож|сделай\p{L}*\s+как\s+на/u.test(clause) &&
      !/(?:^|\s)не\s+(?:исправ|сверя|передел|меня|пересоб)/u.test(clause);
  }) && !clauses.some(clause => parts.test(clause) && /(?:поменя|измен|сделай|исправ|убери|добав|замени|оставь|сохрани)\p{L}*/u.test(clause));
}

/** Drawings establish dimensions. A target must carry a specified appearance in this turn. */
export function appearanceTargets(input: Pick<WebTurnInput, 'text' | 'images'>, notes: readonly SourceNote[]): number[] {
  const text = input.text.replace(/ё/giu, 'е');
  if (!input.images.length ||
      /(?:только|исключительно)\s+(?:изменить\s+|проверь\s+|возьми\s+)?(?:габарит\p{L}*|размер\p{L}*)|без\s+сверки\s+внешн\p{L}*\s+вид\p{L}*/iu.test(text))
    return [];
  const explicit = explicitlyTargetedImages(text, input.images.length);
  if (explicit.length) return explicit;
  const declared = [...new Set(notes.filter(note => note.role === 'appearance' || note.role === 'mixed').map(note => note.image))]
    .sort((a, b) => a - b);
  if (declared.length) return declared;
  if (!sameAppearance.test(text) && !targetDesignation.test(text) && !requestsReferenceRepair(text)) return [];
  if (/(?:черно-бел\p{L}*|размерн\p{L}*)\s+чертеж\p{L}*/iu.test(text) && !targetDesignation.test(text)) return [];
  const drawing = /черт[её]ж|(?:размерн|монтажн)\p{L}*\s+(?:схем|план)|\b(?:schematic|drawing)\b/iu;
  const technical = new Set(notes.filter(note => note.role === 'specification' ||
    note.role === 'layout' && drawing.test([input.images[note.image - 1]?.name ?? '', note.subject, ...note.layout].join(' ')))
    .map(note => note.image));
  return input.images.map((_, index) => index + 1).filter(id => !technical.has(id));
}

export class AppearanceReviewError extends Error {
  readonly code = 'MODEL_INVALID';
}

/** Existing work is reviewed as a whole only when the current turn authorizes it. */
export function requestsWholeAppearance(input: Pick<WebTurnInput,'current'|'text'|'images'>):boolean {
  if (!input.current || !appearanceTargets(input,[]).length) return false;
  if (requestsReferenceRepair(input.text)) return true;
  const text=input.text.toLocaleLowerCase('ru').replaceAll('ё','е');
  if (/(?<!\p{L})(?:только|исключительно|кроме|за исключением)(?!\p{L})/u.test(text)) return false;
  if (/(?:всю|весь|все|полностью|целиком)\s+(?:(?:текущ\p{L}*|существующ\p{L}*|наш\p{L}*)\s+)?(?:модел|издели|шкаф|проект|кухн|внешн)[\p{L}]*/u.test(text))
    return !/(?:не|без)\s+(?:передел\p{L}*|измен\p{L}*|пересоб\p{L}*)\s+(?:весь|всю|все|целиком|полностью)/u.test(text);
  if (input.current.modules.length + (input.current.assemblies?.length??0) + input.current.panels.length + (input.current.solids?.length??0)>1)
    return false;
  return /(?:исправь|приведи|подгони|сделай)\s+(?:(?:внешн\p{L}*\s+вид)\s+)?(?:шкаф|пенал|тумб|комод|стол|консол|стеллаж|модел|издели)\p{L}*(?!\p{L})/u.test(text)&&
    !/(?:ручк|рукоят|фасад|створк|полк|ящик|кромк|светильн|подсвет|петл|контур|торец|боковин|креплен|присадк)\p{L}*/u.test(text);
}

export function targetPictures(input: Pick<WebTurnInput, 'images'>, ids: readonly number[]) {
  return ids.flatMap(id => {
    const image = input.images[id - 1];
    if (!image) throw new AppearanceReviewError('Целевое изображение №' + id + ' отсутствует.');
    const original = image.sourceImageNumber && image.sourceImageNumber !== id ? ' В исходной партии №' + image.sourceImageNumber + '.' : '';
    return [{ type: 'text', text: 'Целевое изображение №' + id + (image.name ? ' · ' + image.name : '.') + original }, imageContent(image)];
  });
}

export const comparedViews = z.array(z.object({
  image: z.number().int().positive(), comparison: z.enum(['compared', 'unreadable']),
}).strict()).min(1);
export const singleComparedView = comparedViews.element.pick({ comparison: true });

export function requireCompared(ids: readonly number[], views: z.infer<typeof comparedViews>) {
  const seen = new Set(views.map(view => view.image));
  if (views.length !== ids.length || seen.size !== ids.length || ids.some(id => !seen.has(id)))
    throw new AppearanceReviewError('Нет результата сверки для каждого приложенного целевого изображения.');
  const unreadable = views.find(view => view.comparison === 'unreadable');
  if (unreadable) throw new AppearanceReviewError('Не удалось сверить внешний вид с изображением №' + unreadable.image + '.');
}

/** Split only on real size/transport limits or on an invalid group verdict. Do not treat a refusal as a comparison. */
export async function reviewTargetBatches<T>(
  input: Pick<WebTurnInput, 'images'>, ids: readonly number[], ctx: StepContext, review: (ids: readonly number[]) => Promise<T>,
): Promise<T[]> {
  async function part(selected: readonly number[]): Promise<T[]> {
    const midpoint = Math.ceil(selected.length / 2);
    const split = async () => [...await part(selected.slice(0, midpoint)), ...await part(selected.slice(midpoint))];
    if (selected.length > 1 && !referencesFitInline(input, selected)) return split();
    try {
      return [await review(selected)];
    } catch (error) {
      if (selected.length > 1 && Date.now() < ctx.deadline &&
          (error instanceof AppearanceReviewError || isProviderInputLimit(error) || isProviderOutputLimit(error) ||
            isProviderError(error) && ['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(error.code)))
        return split();
      throw error;
    }
  }
  for (const id of ids)
    if (!Number.isSafeInteger(id) || !input.images[id - 1]) throw new AppearanceReviewError('Целевое изображение №' + id + ' отсутствует.');
  return ids.length ? part(ids) : [];
}

const difference = z.object({
  feature: z.enum(['layout', 'silhouette', 'profile', 'handle', 'mounting', 'material']),
  observation: z.string().trim().min(1).max(240), correction: z.string().trim().min(1).max(240),
}).strict();
const verdictSchema = z.object({
  views: z.array(comparedViews.element.extend({ differences: z.array(difference).max(4) })).min(1),
}).strict();
const singleVerdictSchema = singleComparedView.extend({ differences: z.array(difference).max(4) });
const reviewTool = furnitureTool('furniture_compare_geometry', 'Сверить видимые признаки фактической геометрии CAD с целевыми изображениями.', verdictSchema);
const singleReviewTool = furnitureTool('furniture_compare_geometry', 'Сверить один целевой вид с контрольными проекциями CAD.', singleVerdictSchema);

function sceneEvidence(scene: Scene) {
  const visible = (role: string | undefined) => role === 'front' || role === 'drawer-front' || role === 'fixed-fascia' ||
    role === 'side' || role === 'handle' || role === 'countertop' || role === 'shelf';
  return JSON.stringify({
    bounds: scene.bounds, modules: scene.modules,
    surfaces: scene.panels.filter(panel => visible(panel.role) || panel.milling?.length).map(panel => ({
      id: panel.id, name: panel.name, role: panel.role, materialId: panel.materialId, min: panel.min, max: panel.max,
      milling: panel.milling?.length,
    })),
    hardware: scene.solids?.filter(part => part.role?.includes('handle')).map(({ id, materialId, min, max }) => ({ id, materialId, min, max })),
    materials: scene.materials.map(({ id, name, color, texture }) => ({ id, name, color, texture })),
  });
}

export async function verifyAndCorrectAppearance(
  input: WebTurnInput, notes: readonly SourceNote[], ctx: StepContext, candidate: Proposal, options: Options = {},
): Promise<Proposal> {
  if (input.current && !options.existing) return candidate;
  const targets = options.targetImages ?? appearanceTargets(input, notes);
  if (!targets.length) return candidate;
  const brief = input.current ? input.text : userBrief(input);
  const captions = notesText(notes.filter(note => targets.includes(note.image)));
  let result = candidate;
  for (let attempt = 0; attempt < 2; attempt++) {
    const scene = compileScene(result.spec);
    const geometry = sceneEvidence(scene);
    const raster = 'data:image/png;base64,' + (await makeReviewImage(scene, attempt === 0 ? options.publishedGlb : undefined)).toString('base64');
    const groups = await reviewTargetBatches(input, targets, ctx, async ids => {
      const single = ids.length === 1;
      const tool = single ? singleReviewTool : reviewTool;
      ctx.report?.({ stage: 'review', title: 'Сверяю фактическую модель с целевым видом', detail: ids.map(id => '№' + id).join(', ') });
      const detail = options.detail && ids.includes(options.detail.image) ? options.detail : undefined;
      const content = [
        { type: 'text', text: brief + '\n' + captions + '\n' + (options.observations ?? '') + '\nПоложение, размеры и отделка CAD в миллиметрах:\n' + geometry },
        ...targetPictures(input, ids),
        ...(detail ? [{ type: 'text', text: 'Фрагмент изображения №' + detail.image },
          { type: 'image_url', image_url: { url: 'data:' + (detail.bytes[0] === 137 ? 'image/png' : 'image/jpeg') +
            ';base64,' + detail.bytes.toString('base64') } }] : []),
        { type: 'text', text: 'Фактические контрольные виды текущей CAD-модели. Изометрия сверху, фронтальный вид снизу.' },
        { type: 'image_url', image_url: { url: raster } },
      ];
      const reply = await ctx.call({ session: ctx.session, deadline: ctx.deadline, tools: [tool],
        forceTool: tool.function.name, messages: [
          { role: 'system', content: (single
            ? 'Сравни один приложенный целевой вид с последним контрольным кадром CAD. Приложенный фрагмент, если есть, показывает часть того же исходника. Верни один результат с comparison и differences. '
            : 'Сравни пиксели каждого целевого изображения с последним контрольным кадром CAD. Верни отдельный результат по каждому номеру. ') +
            'Сверь устройство мебели, форму и размеры отдельных видимых деталей, стыки, назначение и расположение секций, ручки и отделку. ' +
            'Явные пожелания и размеры заказчика важнее перспективы и теней. В обрезанных и перекрытых зонах сравни только наблюдаемые признаки мебели. ' +
            'У образца отделки проверяй показанный цвет и поверхность, а у крупного плана — только видимый участок изделия. ' +
            'Не считай интерьер, свет, скрытый крепёж или разницу ракурсов дефектами. Если кадр нельзя прочитать, укажи unreadable. ' +
            'В differences пиши только конкретное исправимое расхождение и его деталь или расположение.' },
          { role: 'user', content },
        ], ...(ids.length > 1 ? { retryConnection: false } : {}),
      }, 'review', 'split');
      let views: z.infer<typeof verdictSchema>['views'];
      try {
        const raw = readStep(reply, tool.function.name, z.unknown());
        const direct = single ? singleVerdictSchema.safeParse(raw) : undefined;
        // The CAD frame is not a target. Bind an unnumbered verdict to the
        // actual original sent in this request; legacy views keep strict IDs.
        views = direct?.success ? [{ image: ids[0], ...direct.data }] : verdictSchema.parse(raw).views;
      }
      catch { throw new AppearanceReviewError('Модель не вернула проверяемый результат визуальной сверки.'); }
      requireCompared(ids, views);
      return views;
    });
    const differences = groups.flat().flatMap(view => view.differences);
    const issues = groups.flat().flatMap(({ image, differences }) =>
      differences.map(issue => 'Изображение №' + image + ' · ' + issue.observation + ' · Правка — ' + issue.correction));
    if (!issues.length) {
      options.onComparison?.({ kind: 'matched' });
      ctx.report?.({ stage: 'review', title: 'Целевые изображения сверены с итоговой моделью' });
      return result;
    }
    if (options.existing==='verify-only') {
      options.onComparison?.({ kind: 'different', observation: differences[0].observation });
      ctx.report?.({stage:'review',title:'Сверка выявила различия с контрольным видом'});
      return result;
    }
    if (attempt === 1) throw new AppearanceReviewError('После правки осталось визуальное расхождение. ' + issues[0].slice(0, 220));

    ctx.report?.({ stage: 'review', title: 'Исправляю найденное расхождение в CAD' });
    const schema = editObjectsToolSchema(scene);
    const tool = furnitureTool('furniture_edit_objects', 'Исправить видимые расхождения в действительной геометрии.', schema);
    const fix = await ctx.call({
      session: ctx.session, deadline: ctx.deadline, tools: [tool], forceTool: tool.function.name,
      messages: [
        { role: 'system', content: 'Исправь только перечисленные расхождения по действительным ID и доступным CAD-операциям. ' +
          'Сохрани прочие детали, количество, размеры и размещение, прямо зафиксированные заказчиком. Не отвечай обещанием будущей правки.' },
        { role: 'user', content: brief + '\nВидимые расхождения:\n' + issues.join('\n') +
          '\nФактическая геометрия и материалы:\n' + geometry + '\nПараметры корпусов:\n' + JSON.stringify(result.spec.modules) },
      ],
    }, 'review');
    try {
      const edited = editExisting(result.spec, readStep(fix, tool.function.name, schema));
      if (!edited.changed) throw new AppearanceReviewError('Выявленное расхождение осталось без исправления.');
      const next = { ...result, spec: edited.spec, text: result.text + '\nИсправлен внешний вид по контрольной сверке.' };
      result = options.validate?.(next) ?? next;
    } catch (error) {
      if (error instanceof AppearanceReviewError) throw error;
      throw new AppearanceReviewError('Автоматическая правка внешнего вида не прошла проверку CAD.');
    }
  }
  return result;
}
