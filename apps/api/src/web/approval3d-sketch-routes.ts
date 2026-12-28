import type { FastifyInstance, FastifyRequest } from 'fastify';
import { exportApprovalSketch } from './approval3d-sketch.js';
import type { createApprovalExportGate } from './approval3d-export-gate.js';
import type { Approval3dStore } from './approval3d-store.js';
import { WebError, type WebRuntime } from './types.js';
import { id } from './web-input.js';

type Params = { id: string; revisionId: string };
const path = '/approval3d/projects/:id/revisions/:revisionId/sketch.b3d';

export function registerApproval3dSketchRoutes(
  app: FastifyInstance,
  store: Approval3dStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  exportB3d: WebRuntime['exportB3d'],
  claimExport: ReturnType<typeof createApprovalExportGate>,
) {
  app.get<{ Params: Params; Querystring: Record<string, unknown> }>(path, { exposeHeadRoute: false }, async (request, reply) => {
    const owner = await requireOwner(request);
    const projectId = id(request.params.id, 'Проект не найден.');
    const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
    if (Object.keys(request.query).length || request.headers['transfer-encoding'] ||
        Number(request.headers['content-length'] ?? 0) !== 0)
      throw new WebError(400, 'Для скачивания эскиза выберите сохранённую редакцию без дополнительных параметров.');
    const selected = { projectId, revisionId };
    const source = await store.sketchSource(owner, selected);
    const release = claimExport(owner, 'sketch');
    let result;
    try {
      result = await exportApprovalSketch(source, exportB3d);
      if (await requireOwner(request) !== owner) throw new WebError(403, 'Доступ к проекту изменился.');
      await store.assertSketchOwner(owner, selected);
    } finally {
      release();
    }
    const { bytes, report, incompleteSize } = result;
    const { visualOnlyRadii, extrudedBoxes, turnedProfiles } = report.details;
    const warnings = `incomplete=${Number(incompleteSize)},radii=${visualOnlyRadii},extruded=${extrudedBoxes},turned=${turnedProfiles}`;
    const name = encodeURIComponent(`ЭСКИЗ-редакция-${source.number}.b3d`);
    const confirmedRows = report.sectionAxes?.filter(row => row.status === 'confirmed').length;
    if (confirmedRows) reply.header('X-Pero-Sketch-Sections', String(confirmedRows));
    if (report.deskSupport) reply.header('X-Pero-Sketch-Desk-Support', report.deskSupport.status);
    return reply.type('application/octet-stream')
      .header('Cache-Control', 'no-store')
      .header('Content-Disposition', `attachment; filename="SKETCH-rev-${source.number}.b3d"; filename*=UTF-8''${name}`)
      .header('X-Pero-Sketch-Kind', report.kind)
      .header('X-Pero-Sketch-Revision', revisionId)
      .header('X-Pero-Sketch-Parts', report.parts)
      .header('X-Pero-Sketch-Motions', report.motions)
      .header('X-Pero-Sketch-Sha256', report.sha256)
      .header('X-Pero-Sketch-Warnings', warnings)
      .send(bytes);
  });
}
