import type {Snapshot} from '../agent/workspace.js';
import type {BoringAudit} from '../kernel/boring-audit.js';
import {boringSummary} from '../kernel/boring-summary.js';

// Для интерфейса используем названия из исходной редакции. Разные панели с одним
// названием различаются по номеру внутри конкретного B3D, даже при общем фасаде.
export function boringReport(audit:BoringAudit,expected:number,snapshot:Snapshot){
  const names=new Map(snapshot.result.scene.panels.map(p=>[p.id,p.name]));
  const rows=audit.holes.map(h=>({
    panel:h.sourceId?names.get(h.sourceId)??null:null,panelId:h.panelId,
    status:h.status,side:h.side,diameterMm:h.diameterMm,depthMm:h.depthMm,
    effectiveDepthMm:h.effectiveDepthMm,through:h.through,edgeBand:h.edgeBand,
  }));
  const mapped=rows.filter(r=>r.status==='matched');
  const complete=mapped.length===expected&&rows.length===expected&&audit.matched===mapped.length;
  const coverage=audit.coverage==='checked'&&!complete?'partial':audit.coverage;
  return {expected,coverage,matched:mapped.length,through:audit.through,banded:audit.banded,rows,
    summary:boringSummary(audit,expected)};
}
