/* Компиляция TurnPlan в job: домен → валидация → геометрия → v5/v6 команды.
 * Порядок ТЗ 9 (шаги 5–7): DomainReducer → GeometryKernel → ValidationService
 * → SceneDiff → PlanCompiler → precondition → immutable job.
 */

import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  reducePlan, moduleRootKey,
  type FurnitureSpec, type TurnPlan, type TurnPlanPropose, type FurnitureModule,
} from '@bazis/domain';
import { validateSpec } from '@bazis/validation';
import { buildModuleGeometry } from '@bazis/geometry';
import { builtinCatalog, bundledFastenerDb, type CatalogRevision } from '@bazis/catalogs';
import { emitModule, emitDeleteManagedRoot, emitFastenerDb, buildCabinetFasteners, identityProfile, RefAllocator, validateV5Commands } from '@bazis/bazis';
import { canonicalHash, payloadHashV6, type JobId, type V5Cmd, type V5Job } from '@bazis/contracts';
import { JobRepo, type TurnRepo } from '@bazis/storage';

export interface PipelineDeps {
  pool: Pool;
  /** Протокол выдачи заданий агенту: 5 (совместимость) или 6 (production). */
  protocol: 5 | 6;
}

export async function loadCurrentSpec(pool: Pool, projectId: string): Promise<FurnitureSpec> {
  const r = await pool.query(
    `SELECT spec FROM project_revisions
     WHERE project_id=$1 AND status='verified'
     ORDER BY revision DESC LIMIT 1`, [projectId]);
  if (r.rowCount) return r.rows[0].spec as FurnitureSpec;
  return {
    schemaVersion: 1,
    projectId: projectId as never,
    revision: 0,
    units: 'mm',
    workshopProfileId: 'default',
    catalogRevision: 1,
    modules: [],
    decisions: [],
  };
}

export async function saveProposedSpec(pool: Pool, projectId: string, spec: FurnitureSpec, geometryHash: string): Promise<void> {
  await pool.query(
    `INSERT INTO project_revisions (project_id, revision, status, spec, geometry_hash)
     VALUES ($1,$2,'proposed',$3,$4)`,
    [projectId, spec.revision, JSON.stringify(spec), geometryHash]);
}

export async function markSpecVerified(pool: Pool, projectId: string, revision: number): Promise<void> {
  await pool.query(
    `UPDATE project_revisions SET status='verified'
     WHERE project_id=$1 AND revision=$2`,
    [projectId, revision]);
}

/** Компиляция плана в команды и job. Возвращает apply job payload. */
export function compilePlan(input: {
  projectId: string;
  before: FurnitureSpec;
  after: FurnitureSpec;
  plan: TurnPlanPropose;
  catalog: CatalogRevision;
  protocol: 5 | 6;
  jobId: string;
  turnId: string;
  workspaceId: string;
  agentSessionId: string | null;
}): { payload: Record<string, unknown>; payloadHash: string; geometryHash: string; cmds: V5Cmd[]; expected: Record<string, unknown> } {
  const { before, after, catalog, projectId } = input;
  const profile = identityProfile;
  const alloc = new RefAllocator();
  const cmds: V5Cmd[] = [];

  // 0. База крепежа — ДО всех команд (ТЗ 8.4): fastener-команды ниже ссылаются
  //    на позиции из неё; без базы префлайл отверг бы задание.
  const fastenerDbCmd = emitFastenerDb();
  if (fastenerDbCmd) cmds.push(fastenerDbCmd);
  const fastenerDb = bundledFastenerDb()?.db ?? null;

  // 1. Удаление перестраиваемых модулей — ТОЛЬКО по их root key (ТЗ 16:
  //    изменённый модуль удаляется и собирается заново в одной транзакции;
  //    соседние модули и их UIDs не трогаются). Перестраиваются модули,
  //    затронутые планом: отсутствующие в after либо изменившиеся.
  const touched = new Set<string>();
  if (input.plan.kind === 'propose') {
    for (const op of input.plan.operations) {
      if (op.op === 'replaceModule') touched.add(op.moduleId as string);
      if (op.op === 'removeModule') touched.add(op.moduleId as string);
      if (op.op === 'addModule') touched.add(op.module.id as string);
    }
  }
  let rootsDeleted = 0;
  for (const m of before.modules) {
    const inAfter = after.modules.find((x) => x.id === m.id);
    const rebuild = !inAfter || touched.has(m.id as string);
    if (rebuild) {
      cmds.push(emitDeleteManagedRoot(moduleRootKey(projectId, m.id as string)));
      rootsDeleted++;
    }
  }

  // 2. Сборка модулей: новых и перестроенных (не перестроенные пропускаем —
  //    их панели уже стоят в сцене).
  let geometryHashSeed = '';
  for (const m of after.modules) {
    const build = touched.has(m.id as string) || !before.modules.some((x) => x.id === m.id);
    const geo = buildModuleGeometry(m, {
      materials: catalog.materials,
      thicknessOf: (id) => catalog.materials[id]?.thicknessMm ?? (() => { throw new Error(`материал ${id} отсутствует`); })(),
    });
    geometryHashSeed += canonicalHash(geo.panels.map((p) => [p.id, p.min, p.max])) + ';';
    if (!build) continue;
    const rootKey = moduleRootKey(projectId, m.id as string);
    const emitted = emitModule(
      geo,
      `BAZIS-AI ${m.name}`,
      { rootKey, moduleId: m.id as string, projectId },
      {
        profile, materials: catalog.materials,
        // Крепёж — только для перестраиваемых шкафов, из официальной базы.
        ...(fastenerDb && build ? {
          buildFasteners: (ctx: { geo: typeof geo; refs: Map<string, number> }) =>
            buildCabinetFasteners(ctx, fastenerDb),
        } : {}),
      },
      alloc,
    );
    cmds.push(...emitted.cmds);
  }
  const geometryHash = canonicalHash(geometryHashSeed);
  const rootCount = after.modules.length;
  const panelsCreated = cmds.filter((c) => c.c === 'panel').length;
  const expected = {
    rootsCreated: after.modules.filter((m) => touched.has(m.id as string) || !before.modules.some((x) => x.id === m.id)).length,
    rootsDeleted,
    panels: panelsCreated,
    fasteners: cmds.filter((c) => c.c === 'fastener').length,
    geometryHash,
  };

  const payload: Record<string, unknown> =
    input.protocol === 5
      ? {
          v: 5,
          jobId: input.jobId as JobId,
          method: 'apply',
          cmds,
        } satisfies V5Job as Record<string, unknown>
      : {
          v: 6,
          jobId: input.jobId,
          turnId: input.turnId,
          agentSessionId: input.agentSessionId ?? 'none',
          agentInstanceId: 'see-session',
          documentId: 'see-session-binding',
          projectId: input.projectId,
          generation: 1,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          method: 'apply',
          cmds,
          expectedResult: expected,
        };
  const payloadHash = payloadHashV6(payload as Record<string, unknown>);
  (payload as Record<string, unknown>)['payloadHash'] = payloadHash;

  // Preflight ДО отправки: неизвестные команды/refs/толщины отвергаются тут.
  const issues = validateV5Commands({ v: 5, jobId: input.jobId as never, method: 'apply', cmds });
  if (issues.length) {
    throw new Error('preflight: ' + issues.map((s) => `${s.path}: ${s.message}`).join('; '));
  }
  return { payload, payloadHash, geometryHash, cmds, expected };
}

/** Полный шаг compileAndApply для оркестратора. */
export async function compileAndApply(deps: PipelineDeps, ctx: {
  turnId: string; projectId: string; workspaceId: string;
  plan: TurnPlan; spec: FurnitureSpec; catalog: CatalogRevision;
  agentSessionId: string | null; idPool: { moduleIds: string[] };
}): Promise<
  | { kind: 'dispatched'; jobId: string; payloadHash: string }
  | { kind: 'failed'; code: string; text: string }
> {
  const { plan, spec: before, catalog } = ctx;
  if (plan.kind !== 'propose') {
    return { kind: 'failed', code: 'AMBIGUOUS_PLAN', text: 'compileAndApply ожидает propose' };
  }

  // Reduce + validate.
  let after: FurnitureSpec;
  try {
    const reduced = reducePlan(before, plan, ctx.idPool);
    after = reduced.spec;
  } catch (e) {
    return { kind: 'failed', code: (e as Error).name === 'DomainError' ? 'AMBIGUOUS_PLAN' : 'GEOMETRY_INVALID', text: (e as Error).message };
  }
  const issues = validateSpec(after, catalog);
  if (issues.length) {
    return { kind: 'failed', code: 'GEOMETRY_INVALID', text: issues.map((s) => `${s.path}: ${s.message}`).join('; ') };
  }

  // Geometry hash и proposed-ревизия.
  let compiled: ReturnType<typeof compilePlan>;
  const jobId = randomUUID();
  try {
    compiled = compilePlan({
      projectId: ctx.projectId, before, after, plan, catalog,
      protocol: deps.protocol, jobId,
      turnId: ctx.turnId, workspaceId: ctx.workspaceId, agentSessionId: ctx.agentSessionId,
    });
  } catch (e) {
    return { kind: 'failed', code: 'SCHEMA_INVALID', text: (e as Error).message };
  }
  await saveProposedSpec(deps.pool, ctx.projectId, after, compiled.geometryHash);

  // Отмена перед dispatch: cancel_generation проверяется транзакционно в enqueue.
  const jobs = new JobRepo(deps.pool);
  await jobs.enqueue({
    turnId: ctx.turnId, workspaceId: ctx.workspaceId,
    agentSessionId: ctx.agentSessionId,
    method: 'apply', protocol: deps.protocol,
    payload: compiled.payload, payloadHash: compiled.payloadHash,
    expectedSceneHash: null,
    expectedResult: compiled.expected,
  });
  return { kind: 'dispatched', jobId, payloadHash: compiled.payloadHash };
}

/** Выдать пул новых module IDs (по ТЗ пул выдаётся backend'ом в
 *  furniture_context; addModule может использовать только эти ID). */
export function allocateIdPool(existing: string[], size = 8): { moduleIds: string[] } {
  const taken = new Set(existing);
  const out: string[] = [];
  let n = 1;
  while (out.length < size) {
    const id = `m-${n}`;
    if (!taken.has(id)) out.push(id);
    n++;
  }
  return { moduleIds: out };
}

export type { TurnRepo };
export { randomUUID as cryptoUuid } from 'node:crypto';

export function defaultCatalogFor(): CatalogRevision {
  return builtinCatalog();
}
