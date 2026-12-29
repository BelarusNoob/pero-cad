import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { compile, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { parseSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { isKnowledgeBrief } from '../../../../scripts/approval3d/knowledge-brief.js';
import { visibleBrief } from './approval3d-maker-advice.js';
import type { KnowledgeSelection } from './approval3d-knowledge-binding.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import { checkApproval } from './approval3d-ai.js';
import { photoDeskOrigin, type DeskRevision } from './approval3d-desk-origin.js';
import { canEditDrawerBox, checkDrawerBoxes } from './approval3d-drawer-box.js';
import {
  deepSeekId, isReasoningEffort, parseApprovalInference, type ApprovalInference, type ReasoningEffort,
} from './approval3d-model-profiles.js';
import { approvalTurnHash, repeatedCall } from './approval3d-model-budget.js';
import { assertLegCount, deskSupportField, type DeskSupport, type DeskSupportReport } from './approval3d-support-input.js';
import { checkDeskSupport, supportAnswer } from './approval3d-support-model.js';
import { hasSectionAxes, sectionReport } from './approval3d-section.js';
import { assembleCarcass } from './approval3d-carcass.js';
import { checkControlRevision, checkRecipe, hasControlDimensions } from './approval3d-ai-preserve.js';
import { measureLayout } from '../../../../scripts/approval3d/geometry-layout.mjs';
import { actualMeasurements, revisionChanges, type ApprovalRequirements } from './approval3d-requirements.js';
import { WebError } from './types.js';

const projectFields = 'p.id, p.name, p.updated_at AS "updatedAt", p.current_id AS "currentId"';
type Summary = { id: string; name: string; updatedAt: Date; currentId: string };
type Revision = { id: string; number: number; note: string; answer: string; createdAt: Date; quick: boolean };
type Approval = { spec: object; scene: ApprovalScene; answer: string; recipe?: unknown };
type Base = { projectId: string; revisionId: string };
export type SketchRow = {
  number: number; spec: unknown; scene: ApprovalScene; requirements?: ApprovalRequirements; hasRequirements: boolean;
  recipe: unknown; hasRecipe: boolean;
};
const plainSpec = `r.spec - ARRAY(SELECT key FROM jsonb_object_keys(r.spec) AS key WHERE starts_with(key, '_approval'))`;
type InferenceRow = { hasInference: boolean; inference: unknown; hasReasoningEffort: boolean; reasoningEffort: unknown };
const inferenceFields = `r.spec ? '_approvalInference' AS "hasInference", r.spec -> '_approvalInference' AS inference,
  r.spec ? '_approvalReasoningEffort' AS "hasReasoningEffort", r.spec -> '_approvalReasoningEffort' AS "reasoningEffort"`;

type InferenceDetails = { inference?: ApprovalInference; reasoningEffort?: ReasoningEffort };

function checkedInference(value: unknown, reasoningEffort: unknown): InferenceDetails {
  const inference = parseApprovalInference(value);
  if (reasoningEffort === undefined) return inference ? { inference } : {};
  if (inference?.profileId !== deepSeekId || !isReasoningEffort(reasoningEffort))
    throw new WebError(500, 'Не удалось проверить сохранённый уровень рассуждения модели ИИ.');
  return { inference, reasoningEffort };
}

function savedInference(row: InferenceRow) {
  return checkedInference(row.hasInference ? row.inference : undefined, row.hasReasoningEffort ? row.reasoningEffort : undefined);
}

export const sketchFields = `r.number, r.scene,
  r.spec -> '_approvalRecipe' AS recipe, r.spec ? '_approvalRecipe' AS "hasRecipe",
  ${plainSpec} AS spec,
  r.spec ? '_approvalRequirements' AS "hasRequirements", r.spec -> '_approvalRequirements' AS requirements`;

function savedSupport(requirements?: ApprovalRequirements | null) {
  if (requirements?.deskSupport === undefined) return;
  const result = deskSupportField.safeParse(requirements.deskSupport);
  if (!result.success || !result.data.side)
    throw new WebError(422, 'Проверьте сохранённое решение об опирании столешницы и сторону опоры.');
  return result.data;
}

// Для схемы без доказанного рецепта показываем в кабинете тот же запрет,
// что при запросе сборки. Открытие старой редакции остаётся доступным.
function supportForOwner(model: Parameters<typeof checkDeskSupport>[0], choice?: DeskSupport): {
  deskSupport?: DeskSupportReport; deskSupportBlocked?: true;
} {
  try {
    const deskSupport = checkDeskSupport(model, choice, true);
    return deskSupport ? { deskSupport } : {};
  } catch (error) {
    // Расхождение с явно заданной опорой по-прежнему требует исправления исходной редакции.
    if (choice || !(error instanceof WebError) || error.statusCode !== 422) throw error;
    return { deskSupportBlocked: true };
  }
}

export function sketchFromRow(row: SketchRow) {
  const { number, spec, scene, requirements, hasRequirements, hasRecipe } = row;
  checkControlledModel(row);
  const source = { number, spec, scene, ...(hasRecipe && { recipe: row.recipe }), ...(hasRequirements && { requirements }) };
  checkDrawerBoxes(source, requirements);
  const carcass = assembleCarcass(source, requirements?.carcassThicknessMm);
  if (hasSectionAxes(source.recipe, requirements)) sectionReport(source.recipe, scene, requirements, carcass);
  return source;
}

export type ApprovalImage = { id?: string; name: string; mime: string; bytes: Buffer };
type Prepared = InferenceDetails & {
  knowledge?: KnowledgeSelection;
  note: string; model: Approval; images: ApprovalImage[]; base?: Base & { scene: ApprovalScene };
  quick: boolean; requirements?: ApprovalRequirements;
};

// Даже если поле потерялось в одной из копий, сверяем всю выбранную редакцию.
function checkControlledModel({ spec, scene, recipe, hasRecipe = recipe != null }: {
  spec: unknown; scene: unknown; recipe?: unknown; hasRecipe?: boolean;
}) {
  if (![spec, scene, recipe].some(hasControlDimensions)) return false;
  const model = checkApproval(spec);
  if (!isDeepStrictEqual(model.scene, scene))
    throw new WebError(422, 'Модель и сохранённая сцена расходятся. Проверьте контрольные размеры и детали.');
  if (hasRecipe) checkRecipe(model, recipe);
  return true;
}

function canResize(scene: ApprovalScene, data: unknown, recipe: unknown) {
  if (!recipe) return false;
  try {
    const spec = parseSpec(data);
    if (!isDeepStrictEqual(compile(spec), scene)) return false;
    checkRecipe({ spec, scene }, recipe);
    return true;
  } catch {
    // Устаревший рецепт не должен мешать просмотру сохранённой редакции.
    return false;
  }
}

export class Approval3dStore {
  constructor(private readonly pool: Pool, private readonly knowledge?: KnowledgeProvider) {}

  async list(owner: string) {
    const { rows } = await this.pool.query<Summary>(`
      SELECT ${projectFields} FROM cad_approval3d_projects p
      WHERE p.owner_key=$1 ORDER BY p.updated_at DESC, p.id
    `, [owner]);
    return rows;
  }

  async read(owner: string, projectId: string, revisionId?: string) {
    const { rows } = await this.pool.query<Summary & Omit<Revision, 'id'> & InferenceRow & {
      revisionId: string; scene: ApprovalScene | null; baseScene: ApprovalScene | null; requirements: ApprovalRequirements | null;
      basis: unknown; recipe: unknown; hasRecipe: boolean; knowledge: unknown; knowledgeMode: unknown;
    }>(`
      SELECT ${projectFields}, r.id AS "revisionId", r.number, r.note, r.answer, r.created_at AS "createdAt",
             r.spec @> '{"_approvalQuick":true}'::jsonb AS quick, ${inferenceFields},
             CASE WHEN r.id=COALESCE($3::uuid,p.current_id) THEN r.spec -> '_approvalRequirements' END AS requirements,
             CASE WHEN r.id=COALESCE($3::uuid,p.current_id) THEN ${plainSpec} END AS basis,
             CASE WHEN r.id=COALESCE($3::uuid,p.current_id) THEN r.spec -> '_approvalRecipe' END AS recipe,
             CASE WHEN r.id=COALESCE($3::uuid,p.current_id) THEN r.spec -> '_approvalKnowledge' END AS knowledge,
             CASE WHEN r.id=COALESCE($3::uuid,p.current_id) THEN r.spec ->> '_approvalKnowledgeMode' END AS "knowledgeMode",
             r.spec ? '_approvalRecipe' AS "hasRecipe",
             b.scene AS "baseScene",
             CASE WHEN r.id=COALESCE($3::uuid,p.current_id) THEN r.scene END AS scene
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      LEFT JOIN cad_approval3d_revisions b ON r.id=COALESCE($3::uuid,p.current_id) AND b.project_id=p.id AND b.id=r.base_id
      WHERE p.owner_key=$1 AND p.id=$2 ORDER BY r.number
    `, [owner, projectId, revisionId]);
    const selected = rows.findIndex(row => row.scene !== null);
    if (!rows[selected]?.scene) throw new WebError(404, 'Проект или редакция не найдены.');
    const { id, name, updatedAt, currentId, scene, baseScene, requirements } = rows[selected];
    const { basis, hasRecipe } = rows[selected];
    const recipe = hasRecipe ? rows[selected].recipe : undefined;
    checkDrawerBoxes({ spec: basis, scene, recipe }, requirements);
    const resizable = canResize(scene, basis, recipe);
    const carcass = assembleCarcass({ spec: basis, scene, recipe }, requirements?.carcassThicknessMm);
    const sectionAxes = sectionReport(recipe, scene, requirements, carcass);
    const support = supportForOwner({ spec: basis, scene, recipe }, savedSupport(requirements));
    const revisions = rows.map(row => {
      const { revisionId, number, note, answer, createdAt, quick } = row;
      return { id: revisionId, number, note, answer, createdAt, ...(quick && { quick }), ...savedInference(row) };
    });
    if (support.deskSupport) revisions[selected].answer = supportAnswer(revisions[selected].answer, support.deskSupport);
    const { knowledge, knowledgeMode } = rows[selected];
    const execution = revisions[selected].inference?.execution;
    // У неполной настройки нет режима. Можно показать только сам факт недоступности.
    const showKnowledge = execution !== 'local' && execution !== 'import' &&
      this.knowledge?.allowed(owner) && isKnowledgeBrief(knowledge) &&
      (this.knowledge.mode === undefined ? knowledgeMode === null && knowledge.status === 'unavailable'
        : knowledgeMode === this.knowledge.mode);
    const visible = showKnowledge && this.knowledge ? await visibleBrief(knowledge, owner, this.knowledge) : undefined;
    const revision = {
      ...revisions[selected], ...support, scene, actual: actualMeasurements(scene), layout: measureLayout(scene),
      ...(visible && { knowledge: visible }),
      ...(resizable && { canResize: true }),
      ...(resizable && canEditDrawerBox(recipe, scene) && { canEditDrawerBox: true }),
      ...(sectionAxes.length > 0 && { sectionAxes }),
      ...(carcass && { carcass: { thicknessMm: carcass.thicknessMm, panelCount: carcass.panelCount },
        cabinetCount: carcass.cabinetCount, freeMotionCount: carcass.freeMotionCount }),
      ...(requirements && { requirements }), ...(baseScene && { changes: revisionChanges(baseScene, scene) }),
    };
    return { id, name, updatedAt, currentId, revisions, revision };
  }

  async sketchSource(owner: string, { projectId, revisionId }: Base) {
    const { rows } = await this.pool.query<SketchRow>(`
      SELECT ${sketchFields}
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3
    `, [owner, projectId, revisionId]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return sketchFromRow(rows[0]);
  }

  async assertSketchOwner(owner: string, { projectId, revisionId }: Base) {
    const result = await this.pool.query(`
      SELECT 1 FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3
    `, [owner, projectId, revisionId]);
    if (!result.rowCount) throw new WebError(404, 'Редакция не найдена.');
  }

  async source(owner: string, base: Base) {
    const { rows } = await this.pool.query<InferenceRow & {
      spec: unknown; recipe: unknown; hasRecipe: boolean; image_ids: string[]; requirements: ApprovalRequirements | null; scene: ApprovalScene;
    }>(`
      SELECT ${plainSpec} AS spec, ${inferenceFields}, r.image_ids,
             r.spec -> '_approvalRequirements' AS requirements, r.scene,
             r.spec -> '_approvalRecipe' AS recipe, r.spec ? '_approvalRecipe' AS "hasRecipe"
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3
    `, [owner, base.projectId, base.revisionId]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    const { spec, image_ids, requirements, scene, hasRecipe } = rows[0];
    const recipe = hasRecipe ? rows[0].recipe : undefined;
    checkDrawerBoxes({ spec, scene, recipe }, requirements);
    const carcass = assembleCarcass({ spec, scene, recipe }, requirements?.carcassThicknessMm);
    if (hasSectionAxes(recipe, requirements)) sectionReport(recipe, scene, requirements, carcass);
    if (!checkControlledModel(rows[0]) && recipe && !isDeepStrictEqual(compile(spec), scene))
      throw new WebError(422, 'Модель не совпадает с сохранённой сценой. Уточните исходную редакцию.');
    const deskSupport = checkDeskSupport({ spec, scene, recipe }, savedSupport(requirements));
    const images = image_ids.length ? (await this.pool.query<ApprovalImage>(`
      SELECT id,name,mime,bytes FROM cad_approval3d_images
      WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2,id)
    `, [base.projectId, image_ids])).rows : [];
    return { spec, recipe, images, scene, requirements: requirements ?? undefined, deskSupport, ...savedInference(rows[0]) };
  }

  async previousFlushPedestal(owner: string, base: Base, source: { recipe: unknown; scene: ApprovalScene; images: ApprovalImage[] }) {
    // Идём только по выбранной ветке. Убывание номера исключает цикл при повреждении истории.
    const { rows } = await this.pool.query<DeskRevision>(`
      WITH RECURSIVE branch AS (
        SELECT r.id,r.base_id,r.number FROM cad_approval3d_revisions r
        JOIN cad_approval3d_projects p ON p.id=r.project_id
        WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3
        UNION ALL
        SELECT r.id,r.base_id,r.number FROM cad_approval3d_revisions r
        JOIN branch b ON b.base_id=r.id AND r.number<b.number WHERE r.project_id=$2
      )
      SELECT r.id,r.base_id,r.note,r.image_ids,t.request_key,${sketchFields},r.spec -> '_approvalInference' AS inference
      FROM branch b JOIN cad_approval3d_revisions r ON r.id=b.id
      JOIN cad_approval3d_turns t ON t.owner_key=$1 AND t.project_id=$2 AND t.revision_id=r.id
      ORDER BY r.number
    `, [owner, base.projectId, base.revisionId]);
    const selected = rows.at(-1);
    if (selected?.id !== base.revisionId || !isDeepStrictEqual(selected.scene, source.scene)
        || !isDeepStrictEqual(selected.recipe, source.recipe)) return;
    const origin = photoDeskOrigin(rows, source.images);
    if (!origin) return;
    const { rows: [last] } = await this.pool.query<{ state: string; actual: string | null }>(`
      SELECT state,actual FROM cad_approval3d_provider_attempts WHERE turn_hash=$1 ORDER BY attempt DESC LIMIT 1
    `, [approvalTurnHash(owner, origin.key)]);
    if (last?.state === 'answered' && last.actual === origin.profile) return true as const;
  }

  async turn(owner: string, key: string, hash: string, prepare: (revisionId?: string) => Promise<Prepared>, explicitProfile = false) {
    // Перезапуск зависшего хода доступен только прежнему режиму. Для явного
    // выбора модели истечение срока не даёт разрешения на новую отправку.
    const { rows } = await this.pool.query<{ revision_id: string; sent: boolean }>(`
      INSERT INTO cad_approval3d_turns AS t (owner_key, request_key, request_hash) VALUES ($1,$2,$3)
      ON CONFLICT (owner_key,request_key) DO UPDATE
        SET revision_id=excluded.revision_id, started_at=excluded.started_at
      WHERE NOT $4 AND t.project_id IS NULL AND t.request_hash=excluded.request_hash
        AND t.started_at < clock_timestamp() - interval '6 minutes'
      RETURNING revision_id, EXISTS(SELECT 1 FROM cad_approval3d_provider_attempts WHERE turn_hash=$5) AS sent
    `, [owner, key, hash, explicitProfile, approvalTurnHash(owner, key)]);
    if (!rows.length) {
      const { rows: [prior] } = await this.pool.query<{
        request_hash: string; project_id: string | null; revision_id: string; expired: boolean;
      }>(`
        SELECT request_hash, project_id, revision_id, started_at <= clock_timestamp() - interval '6 minutes' AS expired
        FROM cad_approval3d_turns WHERE owner_key=$1 AND request_key=$2
      `, [owner, key]);
      if (prior && prior.request_hash !== hash) throw new WebError(409, 'Ключ повтора уже использован для другого задания.');
      if (explicitProfile && prior?.expired && !prior.project_id) throw repeatedCall();
      // Для незавершённого запроса клиент сохраняет ключ повтора при ответе 503.
      if (!prior?.project_id) throw new WebError(503, 'Задание ещё выполняется. Повторите запрос позже.');
      return this.read(owner, prior.project_id, prior.revision_id);
    }
    const revisionId = rows[0].revision_id;
    try {
      // Не позволяем заменить неуспешную отправку даже локальной правкой или импортом с тем же ключом.
      if (rows[0].sent) throw repeatedCall();
      return await this.save(owner, key, revisionId, await prepare(revisionId));
    } catch (error) {
      // Истёкший ход с явным профилем нельзя начать заново под тем же ключом
      // даже при остановке до первой записи в журнале отправок.
      await this.pool.query(`
        DELETE FROM cad_approval3d_turns WHERE owner_key=$1 AND request_key=$2 AND revision_id=$3 AND project_id IS NULL
          AND (NOT $4 OR started_at > clock_timestamp() - interval '6 minutes')
      `, [owner, key, revisionId, explicitProfile]);
      throw error;
    }
  }

  private async save(owner: string, key: string, revisionId: string, prepared: Prepared) {
    const { note, model, images, base, quick, knowledge } = prepared;
    const brief = knowledge && isKnowledgeBrief(knowledge.brief) && this.knowledge?.mode === knowledge.mode && this.knowledge
      ? await visibleBrief(knowledge.brief, owner, this.knowledge) : undefined;
    let { requirements } = prepared;
    const { inference, reasoningEffort } = checkedInference(prepared.inference, prepared.reasoningEffort);
    if (base?.scene.controlDimensions) checkControlRevision(base.scene, model.scene);
    checkControlledModel(model);
    checkDrawerBoxes(model, requirements);
    const report = checkDeskSupport(model, requirements?.deskSupport);
    if (requirements?.deskSupport) {
      if (report?.status !== 'confirmed') throw new WebError(422, 'Сверьте опору столешницы с выбранной моделью.');
      if (report.kind === 'legs') assertLegCount(note, report.side);
      // При первом фото сторона определяется по проверенной расстановке тумб.
      requirements = { ...requirements, deskSupport: { ...requirements.deskSupport, side: report.side } };
    }
    const answer = supportAnswer(model.answer, report);
    const carcass = assembleCarcass(model, requirements?.carcassThicknessMm);
    if (hasSectionAxes(model.recipe, requirements)) sectionReport(model.recipe, model.scene, requirements, carcass);
    const projectId = base?.projectId ?? randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: gate } = await client.query<{ paused: boolean }>(
        'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
      );
      if (!gate[0] || gate[0].paused) throw new WebError(503, 'Сайт обновляется. Повторите сохранение через минуту.');
      if (base) {
        // Записи одного проекта упорядочены даже при двух правках от одной ранней редакции.
        const updated = await client.query(`
          UPDATE cad_approval3d_projects SET current_id=$3, updated_at=clock_timestamp()
          WHERE owner_key=$1 AND id=$2
        `, [owner, projectId, revisionId]);
        if (!updated.rowCount) throw new WebError(404, 'Проект не найден.');
      } else {
        await client.query(`
          INSERT INTO cad_approval3d_projects (owner_key,id,current_id,name) VALUES ($1,$2,$3,$4)
        `, [owner, projectId, revisionId, model.scene.name]);
      }
      const imageIds = [];
      for (const { id, name, mime, bytes } of images) {
        if (id) imageIds.push(id);
        else {
          const inserted = await client.query<{ id: string }>(`
            INSERT INTO cad_approval3d_images (project_id,name,mime,bytes) VALUES ($1,$2,$3,$4) RETURNING id
          `, [projectId, name, mime, bytes]);
          imageIds.push(inserted.rows[0].id);
        }
      }
      // Служебные поля исключаются из spec перед следующей правкой и не входят в гостевую сцену.
      const storedSpec = {
        ...model.spec, ...(quick && { _approvalQuick: true }), ...(model.recipe != null && { _approvalRecipe: model.recipe }),
        ...(requirements && { _approvalRequirements: requirements }),
        ...(inference && { _approvalInference: inference }),
        ...(reasoningEffort && { _approvalReasoningEffort: reasoningEffort }),
        ...(knowledge && brief && {
          _approvalKnowledge: brief, _approvalKnowledgeMode: knowledge.mode,
        }),
      };
      await client.query(`
        INSERT INTO cad_approval3d_revisions (id,project_id,number,base_id,note,answer,spec,scene,image_ids)
        SELECT $1,$2,COALESCE(max(number),0)+1,$3,$4,$5,$6,$7,$8 FROM cad_approval3d_revisions WHERE project_id=$2
      `, [revisionId, projectId, base?.revisionId, note, answer, storedSpec, model.scene, imageIds]);
      const completed = await client.query(`
        UPDATE cad_approval3d_turns SET project_id=$4
        WHERE owner_key=$1 AND request_key=$2 AND revision_id=$3 AND project_id IS NULL
      `, [owner, key, revisionId, projectId]);
      if (!completed.rowCount) throw new WebError(409, 'Задание уже запущено повторно.');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return this.read(owner, projectId, revisionId);
  }
}
