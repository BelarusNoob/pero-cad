import { randomUUID } from 'node:crypto';
import type { PlannerAiProposal } from '../../../../packages/web-model/src/planner-ai-types.js';
import type { CadPlannerStore, PlannerProjection } from './cad-planner-store.js';
import {plannerFurnitureScene} from '../../../../packages/web-model/src/planner-export.js';
import {verifyB3dParts} from '../../../../packages/web-model/src/verify-b3d.js';
import type {WebRuntime} from './types.js';
import { WebError } from './types.js';

const lifetimeMs = 15 * 60_000;
const maxCount = 8;
const maxBytes = 128 * 1024 * 1024;

type Pending = {
  owner: string; projectId: string; proposal: PlannerAiProposal; projection: PlannerProjection; expires: number; bytes: number;
};

export class CadPlannerProposals {
  private readonly pending = new Map<string, Pending>();

  async prepareProduct<T extends Pick<PlannerProjection,'scene'>>(projection:T,
    exportB3d:WebRuntime['exportB3d'],signal:AbortSignal){
    signal.throwIfAborted();
    const scene=plannerFurnitureScene(projection.scene);
    try{
      const bytes=await exportB3d(scene);
      signal.throwIfAborted();
      verifyB3dParts(bytes,scene);
      return {...projection,nativeB3d:bytes};
    }catch(error){
      signal.throwIfAborted();
      const detail=error instanceof Error?error.message:'';
      if(/ENOENT|EACCES|EPERM|ETIMEDOUT|SIGKILL/u.test(detail))
        throw new WebError(503,'Экспортёр B3D недоступен. Повторите попытку позже.');
      const reason=/bend/iu.test(detail)?'Проверьте радиус, стык и развёртку гнутых панелей.':
        /contour|profile|milling/iu.test(detail)?'Проверьте контуры и обработку панелей.':
        'Экспортёр не подтвердил состав и геометрию модели.';
      throw new WebError(422,'Предложение не сохранено. Проверка B3D не пройдена. '+reason);
    }
  }

  private removeExpired(now: number) {
    for (const [id, value] of this.pending) if (value.expires <= now) this.pending.delete(id);
  }

  remember(owner: string, projectId: string, baseRevisionId: string, projection: PlannerProjection, summary: string[],
    pendingQuestion?:PlannerAiProposal['pendingQuestion']): PlannerAiProposal {
    const now = Date.now();
    this.removeExpired(now);
    const bytes = projection.glb.length + (projection.nativeB3d?.length??0) + Buffer.byteLength(JSON.stringify(projection.scene));
    if (bytes > maxBytes) throw new WebError(422, 'Предпросмотр слишком велик. Уменьшите число объектов.');
    const live = [...this.pending.values()];
    if (live.length >= maxCount || live.reduce((total, entry) => total + entry.bytes, bytes) > maxBytes)
      throw new WebError(503, 'Сейчас открыто слишком много предложений. Отмените старое или повторите запрос позже.');
    const expires = now + lifetimeMs;
    const proposal: PlannerAiProposal = { kind: 'proposal', id: randomUUID(), baseRevisionId, summary, expiresAt: new Date(expires).toISOString(),
      ...(pendingQuestion&&{pendingQuestion}) };
    this.pending.set(proposal.id, { owner, projectId, proposal, projection, expires, bytes });
    return proposal;
  }

  get(owner: string, projectId: string, id: string) {
    this.removeExpired(Date.now());
    const result = this.pending.get(id);
    if (!result || result.owner !== owner || result.projectId !== projectId)
      throw new WebError(404, 'Предложение не найдено или срок предпросмотра истёк.');
    return result;
  }

  discard(owner: string, projectId: string, id: string) {
    const pending = this.pending.get(id);
    if (pending?.owner === owner && pending.projectId === projectId) this.pending.delete(id);
  }

  apply(store: CadPlannerStore, owner: string, projectId: string, id: string, requestKey: string) {
    const { proposal, projection } = this.get(owner, projectId, id);
    if(proposal.pendingQuestion)throw new WebError(422,'Сначала ответьте на вопрос по предпросмотру.');
    return store.revise(owner, projectId, { baseRevisionId: proposal.baseRevisionId, ...projection, requestKey });
  }
}
