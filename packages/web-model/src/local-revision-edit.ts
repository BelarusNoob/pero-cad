import { editCaseworkConstruction, isExactCaseworkParameterEdit } from './casework-construction-edit.js';
import { answerHookPlane, hookPlaneDecision } from './casework-hook-plane.js';
import { applyCurrentEdit, isExactCurrentParameterEdit, type PendingEdit } from './current-edit.js';
import { isStoredDrawerPoseEdit } from './current-motion-edit.js';
import { applyFastCabinetEdit, readFastCabinetParameters } from './fast-cabinet-edit.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import type { WebSpec } from './spec.js';
import { readSurfaceColor } from './surface-color-edit.js';

export function localRevisionEdit(text:string,current:WebSpec,pending:PendingEdit|undefined,casework:boolean):'exact'|'candidate'|undefined {
  if(hookPlaneDecision(text,pending?.caseworkHookPlane)||isExactCurrentParameterEdit(text,current,pending))return 'exact';
  if(readSurfaceColor(text)||!pending&&isStoredDrawerPoseEdit(text,current)||casework&&isExactCaseworkParameterEdit(text)||
    readFastCabinetParameters(text,current)) return 'candidate';
}

/** Run the existing parameter solvers without access to model orchestration. */
export async function planLocalRevisionEdit(input:WebTurnInput):Promise<WebTurnResult|undefined> {
  const direct=answerHookPlane(input)??applyCurrentEdit(input);
  if(direct)return direct;
  if(input.caseworkSource&&isExactCaseworkParameterEdit(input.text)){
    const construction=await editCaseworkConstruction(input,async()=>undefined);
    if(construction)return construction;
  }
  const plan=applyFastCabinetEdit(input);
  if(plan){
    input.onActivity?.({stage:'validation',title:'Проверил параметры и детали текущей редакции'});
    return {...plan,execution:'local-parameters'};
  }
}
