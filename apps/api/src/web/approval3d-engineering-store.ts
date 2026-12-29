import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { canonicalHash } from '@bazis/contracts';
import { parseEngineering, prepareDecision, type EngineeringDecision, type EngineeringInput } from './approval3d-engineering-input.js';
import type { ProductionContext } from './approval3d-production.js';
import { hasSectionAxes } from './approval3d-section.js';
import { checkDeskSupport } from './approval3d-support-model.js';
import { parseRequirements } from './approval3d-requirements.js';
import { sketchFields, sketchFromRow, type SketchRow } from './approval3d-store.js';
import { WebError } from './types.js';

type Selection = { owner: string; projectId: string; revisionId: string };
type Row = { id: string; number: number; createdAt: Date; decision: EngineeringDecision };
const ownerRevision = 'p.owner_key=$1 AND p.id=$2 AND r.id=$3';
const missing = () => new WebError(404, 'Редакция не найдена.');
const keyConflict = () => new WebError(409, 'Ключ повтора уже использован для другого решения.');
const changed = () => new WebError(409, 'Проверьте последнее решение для этой редакции. Обновите историю и подтвердите данные.');

type AssemblyRow = SketchRow & {
  decisionId: string | null; decisionNumber: number; decision: EngineeringDecision;
  requestHash: string; expectedDecisionId: string | null; decisionOwner: string | null;
};

function decisionHash({ projectId, revisionId }: Selection, input: EngineeringInput, row: SketchRow) {
  // Совпадение габаритов и движений не доказывает положение опор и перегородок.
  // Сохраняем прежний состав отпечатка для всех решений без осей.
  const source = { spec: row.spec, scene: row.scene, recipe: row.recipe, requirements: row.requirements };
  return canonicalHash({ projectId, revisionId, input,
    ...(row.requirements?.deskSupport && { desk: source }),
    ...(hasSectionAxes(row.recipe, row.requirements) && { sections: source }),
  });
}

function verifiedDecision(row: AssemblyRow, selection: Selection) {
  try {
    // Восстанавливаем тот же ввод, по которому save записал отпечаток, включая предыдущее решение.
    const { questions, ...fields } = row.decision;
    const { expectedDecisionId } = row;
    if ((row.decisionNumber === 1) !== (expectedDecisionId === null)) throw changed();
    const input = parseEngineering(JSON.stringify({ ...fields, expectedDecisionId }));
    if (decisionHash(selection, input, row) !== row.requestHash ||
        !isDeepStrictEqual(prepareDecision(input, row.scene), row.decision)) throw changed();
    return input;
  } catch {
    throw changed();
  }
}

export class Approval3dEngineeringStore {
  constructor(private readonly pool: Pool) {}

  private async selectedRow(selection: Selection) {
    const { owner, projectId, revisionId } = selection;
    // Один снимок редакции и последнего решения. Отзыв не должен открывать доступ к предыдущему подтверждению.
    const { rows: [row] } = await this.pool.query<AssemblyRow>(`
      SELECT ${sketchFields}, d.id AS "decisionId", d.number AS "decisionNumber", d.decision,
             d.request_hash AS "requestHash", prior.id AS "expectedDecisionId", d.owner_key AS "decisionOwner"
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      LEFT JOIN LATERAL (
        SELECT id, number, owner_key, decision, request_hash FROM cad_approval3d_engineering
        WHERE revision_id=r.id ORDER BY number DESC LIMIT 1
      ) d ON true
      LEFT JOIN cad_approval3d_engineering prior
        ON prior.revision_id=r.id AND prior.owner_key=p.owner_key AND prior.number=d.number-1
      WHERE ${ownerRevision}
    `, [owner, projectId, revisionId]);
    if (!row) throw missing();
    // Конфликт владельца нельзя принять за отсутствие решения и начать расчёт с чистого листа.
    if (row.decisionId && row.decisionOwner !== owner) throw changed();
    return row;
  }

  async assemblySource(selection: Selection, decisionId: string) {
    const row = await this.selectedRow(selection);
    if (row.decisionId !== decisionId) throw changed();
    return this.confirmedSource(row, selection.revisionId, decisionId, verifiedDecision(row, selection));
  }

  private confirmedSource(row: AssemblyRow, revisionId: string, decisionId: string, input: EngineeringInput) {
    if (!input.confirmed) throw changed();
    if (input.mode === 'reference' && input.material)
      throw new WebError(422, 'В решении указана замена материала эталона. Проверьте её в БАЗИСе и согласуйте материал в самой модели.');
    const values = row.hasRequirements ? parseRequirements(row.requirements) : undefined;
    if (!values?.width || !values.height || !values.depth || !values.carcassThicknessMm)
      throw new WebError(422, 'Подтвердите в форме ширину, высоту, глубину с ручками и толщину плит корпуса.');
    const { number, ...source } = sketchFromRow(row);
    // Один и тот же барьер до приёма образца и перед каждой выдачей preview или B3D.
    const support = checkDeskSupport(source, values.deskSupport, true);
    if (support?.kind === 'wall')
      throw new WebError(422, 'Для сборки проверьте узел крепления столешницы к стене. Пока доступен эскиз.');
    if (support && (support.status !== 'confirmed' || !values.deskSupport?.side))
      throw new WebError(422, 'Подтвердите опирание столешницы в параметрах редакции перед проверочной сборкой.');
    return { number, revision: { ...source, revisionId, decisionId, requestHash: row.requestHash } };
  }

  async productionSource(selection: Selection): Promise<ProductionContext> {
    const row = await this.selectedRow(selection);
    const { revisionId } = selection;
    const { decisionId, number } = row;
    if (!decisionId) return { ...selection, number, revision: sketchFromRow(row), decision: null };
    verifiedDecision(row, selection);
    const decision = { ...row.decision, id: decisionId, number: row.decisionNumber, revisionId };
    // Проверенное решение передаём вместе со снимком. Расчёт вернёт причины
    // отказа по замерам, опоре и статусу решения до обращения к библиотеке.
    const revision = { ...sketchFromRow(row), revisionId, decisionId, requestHash: row.requestHash };
    return { ...selection, number, revision, decision };
  }

  async state({ owner, projectId, revisionId }: Selection, db: Pool | PoolClient = this.pool) {
    const { rows } = await db.query<Row>(`
      SELECT d.id, d.number, d.created_at AS "createdAt", d.decision
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      LEFT JOIN cad_approval3d_engineering d ON d.revision_id=r.id AND d.owner_key=p.owner_key
      WHERE ${ownerRevision} ORDER BY d.number DESC
    `, [owner, projectId, revisionId]);
    if (!rows.length) throw missing();
    const history = rows.filter(row => row.id).map(({ decision, id, number, createdAt }) =>
      ({ ...decision, id, number, createdAt, revisionId }));
    return { current: history[0] ?? null, history, releaseAllowed: false };
  }

  async job(selection: Selection, decisionId: string) {
    const { current } = await this.state(selection);
    if (!current || current.id !== decisionId || !current.confirmed || current.mode !== 'reference' ||
        !current.referenceSha256 || !current.measurements)
      throw new WebError(409, 'Для этого задания нужен действующий подтверждённый эталон.');
    const { revisionId, referenceSha256, material } = current;
    const { width, height, depth } = current.measurements;
    return {
      version: 1, confirmed: true, revisionId, decisionId, referenceSha256,
      dimensions: { width, height, depth }, ...(material && { material }),
    };
  }

  async save(selection: Selection, key: string, input: EngineeringInput) {
    const { owner, projectId, revisionId } = selection;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [gate] } = await client.query<{ paused: boolean }>(
        'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
      );
      if (!gate || gate.paused) throw new WebError(503, 'Сайт обновляется. Повторите сохранение через минуту.');
      // Блокируем редакцию до проверки последнего решения, в том числе при первом сохранении.
      const revision = await client.query<SketchRow>(`
        SELECT ${sketchFields} FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
        WHERE ${ownerRevision} FOR UPDATE OF r
      `, [owner, projectId, revisionId]);
      if (!revision.rowCount) throw missing();
      if (hasSectionAxes(revision.rows[0].recipe, revision.rows[0].requirements)) sketchFromRow(revision.rows[0]);
      const hash = decisionHash(selection, input, revision.rows[0]);
      const { rows: [prior] } = await client.query<{ request_hash: string }>(
        'SELECT request_hash FROM cad_approval3d_engineering WHERE owner_key=$1 AND request_key=$2', [owner, key],
      );
      if (prior) {
        if (prior.request_hash !== hash) throw keyConflict();
      } else {
        const { rows: [last] } = await client.query<{ id: string; number: number }>(`
          SELECT id, number FROM cad_approval3d_engineering WHERE revision_id=$1 ORDER BY number DESC LIMIT 1
        `, [revisionId]);
        if (input.expectedDecisionId !== (last?.id ?? null))
          throw new WebError(409, 'Решение изменилось в другом окне. Обновите историю.');
        const decision = prepareDecision(input, revision.rows[0].scene);
        const inserted = await client.query(`
          INSERT INTO cad_approval3d_engineering (revision_id,number,owner_key,request_key,request_hash,decision)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_key,request_key) DO NOTHING
        `, [revisionId, (last?.number ?? 0) + 1, owner, key, hash, decision]);
        if (!inserted.rowCount) throw keyConflict();
      }
      const result = await this.state(selection, client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
