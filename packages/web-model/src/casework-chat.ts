import { compileScene } from './scene.js';
import type { WebSpec } from './spec.js';

/** Describe the finished geometry in the chat. The revision holds the engineering notes. */
export function builtCaseworkMessage(spec:WebSpec,includeSize=true){
  const scene=compileScene(spec);
  const sizes=scene.bounds.max.map((v,i)=>Number((v-scene.bounds.min[i]).toFixed(1)).toLocaleString('ru-RU'));
  const count=(kind:'door'|'drawer')=>scene.motions?.filter(m=>m.kind===kind).length??0;
  const details:[string,number][]=[
    ['Открываемых дверец',count('door')],['Выдвижных ящиков',count('drawer')],
    ['Глухих фасадных панелей',scene.panels.filter(p=>p.role==='fixed-fascia'&&p.id.includes('-fixed-band-')).length],
    ['Обувных полок',scene.panels.filter(p=>p.role==='shelf'&&/обув/iu.test(p.name)).length],
    ['Встроенных светильников',scene.solids?.filter(s=>s.role==='lighting').length??0],
  ];
  return [...(includeSize?['Габариты изделия — '+sizes.join(' × ')+' мм.']:[]),...details.filter(([,n])=>n>0).map(([label,n])=>label+' — '+n+'.')].join(' ');
}
