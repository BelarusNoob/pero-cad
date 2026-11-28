import { rotateY, yawMatrix } from '@bazis/geometry';
import { modelError, type Module } from './spec.js';

/** A shared side is manufactured by the adjoining cabinet and must cover the supported carcass. */
export function verifySharedSides(modules: readonly Module[]) {
  const tolerance=.1;
  for (const module of modules) for (const side of ['left','right'] as const) {
    if (!module.sharedSides?.[side]) continue;
    const direction=rotateY([1,0,0],yawMatrix(module.yaw));
    const offset=side==='right'?module.width:0;
    const x=module.x+direction[0]*offset, z=module.z+direction[2]*offset;
    const opposite=side==='right'?'left':'right';
    const supported=modules.some(peer=>{
      if (peer.id===module.id || peer.yaw!==module.yaw || peer.sharedSides?.[opposite] || peer.openCabinetShell?.[opposite] || peer.depth+tolerance<module.depth ||
          peer.y+peer.plinth>module.y+module.plinth+tolerance || peer.y+peer.height+tolerance<module.y+module.height) return false;
      const distance=opposite==='right'?peer.width:0;
      return Math.abs(peer.x+direction[0]*distance-x)<=tolerance && Math.abs(peer.z+direction[2]*distance-z)<=tolerance;
    });
    if (!supported) throw modelError('MODEL_INVALID',module.name+' — у общей боковины отсутствует опора соседнего корпуса.');
  }
}
