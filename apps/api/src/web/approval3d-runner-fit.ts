import { isDeepStrictEqual as same } from 'node:util';
import { checkApproval } from './approval3d-ai.js';
import type { Recipe } from './approval3d-ai-recipe.js';
import { canEditDrawerBox, changeDrawerBoxes, checkDrawerBoxes } from './approval3d-drawer-box.js';
import { explainRunnerFailure, measureRunnerFit } from './approval3d-runner-measure.js';
import type { RunnerOption, RunnerSource, RunnerTemplate } from './approval3d-runner-types.js';
import { WebError } from './types.js';

export { measureRunnerFit };

function option(source: RunnerSource, template: RunnerTemplate, count: number): RunnerOption {
  const stated = (source.recipe as Recipe | undefined)?.drawerBox;
  const { maker, article, nominalMm, physicalDepthMm } = template;
  const box = { ...template.box };
  if (stated?.heightMm !== undefined) box.heightMm = stated.heightMm;
  const runner = { ...template, box };
  const proposal = { maker, article, nominalMm, physicalDepthMm, box };
  const blocked = (issues: string[], measured = 0): RunnerOption => ({ ...proposal, status: 'blocked', issues, measured });
  if (!canEditDrawerBox(source.recipe, source.scene))
    return blocked(['Выберите прямое изделие с ящиками и проверяемым рецептом']);
  const floorTop = box.riseMm + box.bottomMm;
  if (box.heightMm !== undefined && box.heightMm <= floorTop)
    return blocked(['Задана высота боковины ' + box.heightMm.toLocaleString('ru-RU')
      + ' мм, для вкладного дна нужно больше ' + floorTop.toLocaleString('ru-RU') + ' мм']);
  const unchanged = same(stated, box);
  let scene = source.scene;
  if (!unchanged) {
    try {
      scene = changeDrawerBoxes(source, { drawerBox: box }).scene;
    } catch (error) {
      if (!(error instanceof WebError) || error.statusCode !== 422) throw error;
      // Ошибки исходной модели, материалов и восстановления рецепта не относятся к подбору.
      if (source.scene.controlDimensions?.length
          && /^Проверьте данные 3D-модели\. (?:Контрольный размер «|Цепочка от «)/u.test(error.message)) {
        // Прежние редакции без замеров короба могли пройти checkDrawerBoxes без проверки исходника.
        if (!same(checkApproval(source.spec).scene, source.scene)) throw error;
        return blocked(['С этими размерами коробов не сохраняется контрольный размер изделия']);
      }
      if (error.message.startsWith('Проверьте размеры коробов.')) {
        const issues = explainRunnerFailure(source.scene, runner);
        if (issues.length) return blocked(issues);
      }
      if (/волокон|плоскост/iu.test(error.message))
        return blocked(['Не удаётся сохранить направление толщины панелей ящиков']);
      if (/высот|подъём/iu.test(error.message))
        return blocked(['Проверьте заданную высоту стенок и место над вкладным дном']);
      if (/пересеч|свободный ход/iu.test(error.message))
        return blocked(['Другие детали мешают выдвижению ящиков']);
      throw error;
    }
  }
  const { issues, measurements } = measureRunnerFit(scene, runner);
  if (issues.length) return blocked(issues, measurements.length);
  if (!count || measurements.length !== count) return blocked(['Не удалось проверить все ящики']);
  return {
    ...proposal, issues, measured: count, status: unchanged ? 'fits' : 'change',
    minimumGap: {
      depthMm: Math.min(...measurements.map(m => m.depthMm)),
      widthMm: Math.min(...measurements.map(m => m.widthMm)),
      wallHeightMm: Math.min(...measurements.map(m => m.wallHeightMm)),
    },
  };
}

export function evaluateRunnerFit(source: RunnerSource, templates: readonly RunnerTemplate[]) {
  // У выбранной редакции уже проверено задание. Повторно сверяем фактическую сцену с замерами.
  checkDrawerBoxes(source, undefined, true);
  const count = source.scene.motions.filter(m => m.kind === 'slide').length;
  return { count, items: templates.map(template => option(source, template, count)) };
}
