import assert from 'node:assert/strict';
import { measureSceneMullions } from './kitchen-glazing-datum.mjs';

const axisForPlane = { yz: 0, xz: 1, xy: 2 };
const axes = { x: 0, y: 1, z: 2 };
const millimetreTolerance = .101;
const match = (source, pattern) => pattern === undefined || new RegExp(pattern, 'iu').test(source ?? '');
const sizeOn = (part, axis) => part.max[axis] - part.min[axis];
const bodies = scene => [...scene.panels, ...(scene.solids ?? [])];

function span(parts) {
  assert.ok(parts.length, 'No physical parts match the reference.');
  const min = [0, 1, 2].map(axis => Math.min(...parts.map(part => part.min[axis])));
  const max = [0, 1, 2].map(axis => Math.max(...parts.map(part => part.max[axis])));
  return {min,max,size:max.map((value,axis)=>value-min[axis])};
}
function interval(actual, expected, label) {
  if(expected==null)return;
  const [lo,hi]=Array.isArray(expected)?expected:[expected-millimetreTolerance,expected+millimetreTolerance];
  assert.ok(Number.isFinite(actual)&&actual>=lo&&actual<=hi,
    label+' · ожидается '+lo+'…'+hi+', получено '+actual);
}
function vector(actual, expected, label) {
  for(const [axis,value] of (expected??[]).entries())interval(actual[axis],value,label+' · '+'XYZ'[axis]);
}

function choose(scene, selector = {}) {
  const modules=new Map(scene.modules.map(module=>[module.id,module.name]));
  const materials=new Map(scene.materials.map(material=>[material.id,material]));
  return bodies(scene).filter(part=>{
    const material=materials.get(part.materialId);
    return (!selector.roles||selector.roles.includes(part.role))&&
      match(part.name,selector.name)&&match(part.id,selector.id)&&match(modules.get(part.moduleId),selector.module)&&
      match(material?.name,selector.material)&&match(material?.baseMaterialId??part.materialId,selector.stock)&&
      (!selector.solid||part.geometry?.kind===selector.solid)&&(!selector.plane||part.plane===selector.plane)&&
      (!selector.bent||!!part.bend)&&
      (!selector.at||selector.at.every((band,axis)=>band==null||(part.min[axis]+part.max[axis])/2>=band[0]&&
        (part.min[axis]+part.max[axis])/2<=band[1]));
  });
}

function inspectParts(scene, feature) {
  let parts=choose(scene,feature.selector);
  const materials=new Map(scene.materials.map(material=>[material.id,material]));
  if(feature.aggregateByFitting){
    const groups=Map.groupBy(parts,part=>part.groupId??part.id);
    parts=[...groups.values()].map(members=>{
      const longest=[...members].sort((a,b)=>Math.max(...b.max.map((v,i)=>v-b.min[i]))-Math.max(...a.max.map((v,i)=>v-a.min[i])))[0];
      return {...longest,...span(members)};
    });
  }
  interval(parts.length,feature.count,feature.label+' · число');
  if(feature.each)assert.ok(parts.length,feature.label+' · детали отсутствуют');
  for(const part of parts){
    const stock=materials.get(part.materialId), base=materials.get(stock?.baseMaterialId)??stock;
    const each=feature.each;
    if(!each)continue;
    if(each.thickness!==undefined)interval(part.frame?.thickness??sizeOn(part,axisForPlane[part.plane]),each.thickness,feature.label+' · толщина '+part.name);
    if(each.kind)assert.ok(each.kind.includes(base?.kind),feature.label+' · семейство материала '+part.name);
    if(each.article)assert.equal(base?.product?.article,each.article,feature.label+' · артикул');
    if(each.texture)assert.ok(stock?.texture?.image&&match(stock.texture.image,each.texture),feature.label+' · рисунок '+part.name);
    if(each.rotation!==undefined)interval(stock?.texture?.rotationDeg??0,each.rotation,feature.label+' · направление рисунка');
    if(each.rgb){
      const code=stock?.color??'';
      assert.match(code,/^#[0-9a-f]{6}$/iu,feature.label+' · цвет отсутствует');
      vector([1,3,5].map(offset=>Number.parseInt(code.slice(offset,offset+2),16)),each.rgb,feature.label+' · RGB');
    }
    if(each.radius!==undefined)interval(part.bend?.outerRadius,each.radius,feature.label+' · радиус');
    if(each.arc!==undefined)interval(Math.abs(part.bend?.arcDegrees),each.arc,feature.label+' · угол');
    if(each.ring!==undefined)assert.ok(part.geometry?.kind==='extrusion'&&part.geometry.contours.length===each.ring&&
      part.geometry.contours.every(loop=>loop.length===1&&loop[0].type==='circle'),feature.label+' · круглые контуры');
    if(each.millDepth!==undefined) {
      assert.ok(part.milling?.length,feature.label+' · нет фрезеровки '+part.name);
      for(const cut of part.milling){
        interval(Math.max(...cut.profile.map(point=>point[1])),each.millDepth,feature.label+' · глубина фрезы');
        if(each.openEdge)assert.equal(cut.boundary,'edge-open',feature.label+' · открытая кромка');
        if(each.millFace)assert.equal(cut.face,each.millFace,feature.label+' · сторона фрезеровки');
      }
    }
    if(each.holes!==undefined)interval(part.holes?.length??0,each.holes,feature.label+' · отверстия');
    if(each.size)vector(part.max.map((value,axis)=>value-part.min[axis]),each.size,feature.label+' · '+part.name);
    if(each.min)vector(part.min,each.min,feature.label+' · положение '+part.name);
    if(each.max)vector(part.max,each.max,feature.label+' · положение '+part.name);
  }
  if(feature.size||feature.min||feature.max||feature.horizontalSpan||feature.horizontalShort) {
    const measured=span(parts);
    vector(measured.size,feature.size,feature.label+' · габарит');
    vector(measured.min,feature.min,feature.label+' · минимум');
    vector(measured.max,feature.max,feature.label+' · максимум');
    if(feature.horizontalSpan)interval(Math.max(measured.size[0],measured.size[2]),feature.horizontalSpan,feature.label+' · длинная сторона');
    if(feature.horizontalShort)interval(Math.min(measured.size[0],measured.size[2]),feature.horizontalShort,feature.label+' · короткая сторона');
  }
  return parts.length;
}

function inspectMotion(scene, feature) {
  const selected=choose(scene,feature.selector), ids=new Set(selected.map(part=>part.id));
  const groups=new Map((scene.groups??[]).map(group=>[group.id,group]));
  const motions=(scene.motions??[]).filter(motion=>motion.kind===feature.motion&&
    (feature.axis === undefined || motion.tracks.some(track => track.type === 'hinge' &&
      (feature.axis==='horizontal'?Math.abs(track.axis[1])<.005:Math.abs(track.axis[axes[feature.axis]])>.995))) &&
    (!feature.selector||motion.tracks.some(track=>track.partIds.some(id=>ids.has(id)))));
  interval(motions.length,feature.count,feature.label+' · число механизмов');
  for(const motion of motions){
    if(feature.brand)assert.ok(match(groups.get(motion.id)?.properties?.PERO_HARDWARE_BRAND,feature.brand),
      feature.label+' · серия механизма '+motion.id);
    if(feature.base!==undefined)assert.equal(motion.base,feature.base,feature.label+' · сохранённое положение');
    if(feature.travel) {
      const travel=motion.tracks.filter(track=>track.type==='slide').map(track=>Math.hypot(...track.offset)).sort((a,b)=>a-b);
      assert.equal(travel.length,feature.travel.length,feature.label+' · число траекторий');
      for(const [index,value] of feature.travel.entries())interval(travel[index],value,feature.label+' · ход');
    }
  }
  if(feature.everySelected)for(const part of selected)assert.equal(motions.filter(motion=>motion.tracks.some(track=>track.partIds.includes(part.id))).length,
    1,feature.label+' · самостоятельное движение '+part.id);
  return motions.length;
}

function inspectSections(scene, feature) {
  const axis = axes[feature.axis];
  assert.ok(axis !== undefined, feature.label + ' · ось');
  const parts = choose(scene, feature.selector).sort((a,b)=>a.min[axis]-b.min[axis]);
  const sections = [];
  for (const part of parts) {
    const section = sections.at(-1);
    if (section && part.min[axis] - section.end < feature.minimumGap) {
      section.parts.push(part);
      section.end = Math.max(section.end, part.max[axis]);
    } else sections.push({ parts: [part], end: part.max[axis] });
  }
  assert.equal(sections.length, feature.sizes.length, feature.label+' · число отдельных изделий');
  return sections.map(({parts},index)=>{
    const measured=span(parts);
    vector(measured.size, feature.sizes[index], feature.label+' · изделие '+(index+1));
    return measured.size;
  });
}

function inspectProtrusion(scene, feature) {
  const axis = axes[feature.axis];
  assert.ok(axis !== undefined, feature.label+' · ось');
  const host = span(choose(scene,feature.host));
  const front = span(choose(scene,feature.front));
  const rear = span(choose(scene,feature.rear));
  const sign = Math.sign(front.min[axis]+front.max[axis]-rear.min[axis]-rear.max[axis]);
  assert.notEqual(sign,0,feature.label+' · направление фасада');
  const edge = sign < 0 ? 'min' : 'max';
  const protrusions = choose(scene,feature.selector).map(part => sign * (part[edge][axis]-host[edge][axis]));
  assert.ok(protrusions.length,feature.label+' · накладные детали отсутствуют');
  protrusions.forEach(value=>interval(value,feature.distance,feature.label+' · выступ'));
  return protrusions;
}

function inspectSeams(scene, feature) {
  const parts=choose(scene,feature.selector);
  assert.equal(parts.length,feature.fractions.length+1,feature.label+' · число физических полей');
  if (feature.sourceDatum) {
    assert.equal(feature.axis, 'horizontal', feature.label+' · ось исходного вида');
    const measured = measureSceneMullions(scene, parts, feature);
    for (const [index, mark] of measured.marks.entries())
      assert.ok(mark.error <= feature.tolerance, feature.label+' · шов '+(index+1)+' = '+mark.observed);
    return measured;
  }
  const hull=span(parts);
  const axis=feature.axis==='horizontal'?(hull.size[0]>=hull.size[2]?0:2):axes[feature.axis];
  assert.ok(axis!==undefined&&hull.size[axis]>0,feature.label+' · плоскость стекла');
  const ordered=[...parts].sort((a,b)=>a.min[axis]-b.min[axis]);
  return feature.fractions.map((expected,index)=>{
    const before=ordered[index], after=ordered[index+1];
    assert.ok(after.min[axis]>before.min[axis]&&after.max[axis]>before.max[axis],feature.label+' · совпали два поля');
    const actual=((before.max[axis]+after.min[axis])/2-hull.min[axis])/hull.size[axis];
    assert.ok(Math.abs(actual-expected)<=feature.tolerance,feature.label+' · шов '+(index+1)+' = '+actual);
    return actual;
  });
}

const area2 = r => Math.max(0,r[2]-r[0])*Math.max(0,r[3]-r[1]);
const crop2 = (a,b) => [Math.max(a[0],b[0]),Math.max(a[1],b[1]),Math.min(a[2],b[2]),Math.min(a[3],b[3])];

function inspectFrontage(scene,feature){
  const sinks=choose(scene,feature.anchor), candidates=choose(scene,feature.worktops).filter(top=>
    sinks.some(sink=>[0,2].every(axis=>Math.min(sink.max[axis],top.max[axis])>
      Math.max(sink.min[axis],top.min[axis]))&&Math.abs(sink.max[1]-top.max[1])<55));
  assert.equal(candidates.length,1,feature.label+' · физическая столешница с мойкой');
  const [worktop]=candidates;
  const along=sizeOn(worktop,0)>=sizeOn(worktop,2)?0:2, normal=along===0?2:0;
  const lo=worktop.min[along],hi=worktop.max[along],length=hi-lo;
  const nearby=choose(scene,feature.directionAnchor);
  assert.ok(nearby.length,feature.label+' · ориентир направления');
  const distance=x=>Math.min(...nearby.map(part=>Math.max(0,part.min[along]-x,x-part.max[along])));
  const reverse=distance(lo)<distance(hi);
  const panels=choose(scene,feature.selector).filter(part=>
    part.max[1]<=worktop.max[1]+1&&sizeOn(part,normal)<=45&&part.min[along]>=lo-20&&part.max[along]<=hi+20&&
    (part.min[normal]+part.max[normal])/2>=worktop.min[normal]-28&&
    (part.min[normal]+part.max[normal])/2<=worktop.max[normal]+28);
  assert.ok(panels.length,feature.label+' · фасады под столешницей');
  const bottom=Math.min(...panels.map(part=>part.min[1])),top=worktop.min[1],height=top-bottom;
  assert.ok(height>0,feature.label+' · высота фасадной плоскости');
  const vertical=y=>(top-y)/height, coordinate=x=>(reverse?hi-x:x-lo)/length;
  const projected=panels.map(part=>{
    const ends=[coordinate(part.min[along]),coordinate(part.max[along])].sort((a,b)=>a-b);
    return {part,rect:[ends[0],vertical(part.max[1]),ends[1],vertical(part.min[1])]};
  });
  const visible=rect=>Math.max(0,area2(rect)-(feature.hidden??[]).reduce((sum,mask)=>sum+area2(crop2(rect,mask)),0));
  const seen=new Set();
  const details=feature.fields.map(field=>{
    const options=projected.filter(({part})=>!seen.has(part.id)&&part.role===field.role).map(item=>{
      const intersection=visible(crop2(item.rect,field.rect));
      return {...item,iou:intersection/(visible(item.rect)+visible(field.rect)-intersection)};
    }).sort((a,b)=>b.iou-a.iou);
    const chosen=options[0];
    assert.ok(chosen?.iou>=feature.minimumIoU,feature.label+' · '+field.label+' · сходство '+(chosen?.iou??0).toFixed(3));
    seen.add(chosen.part.id);
    const mat=scene.materials.find(material=>material.id===chosen.part.materialId);
    assert.ok(match(mat?.name,feature.finish),feature.label+' · '+field.label+' · отделка фасада');
    assert.equal((chosen.part.milling??[]).filter(cut=>cut.path?.length&&cut.profile?.some(point=>point[1]>0)).length,
      feature.milling,feature.label+' · '+field.label+' · действительная фрезеровка');
    return {label:field.label,part:chosen.part.id,iou:chosen.iou,rect:chosen.rect};
  });
  assert.ok(!projected.some(({part,rect})=>!seen.has(part.id)&&visible(rect)>feature.extraVisibleArea),
    feature.label+' · лишняя створка на видимой плоскости');
  return details;
}

function inspectRelation(scene, feature) {
  const one = span(choose(scene, feature.first)), two = span(choose(scene, feature.second));
  const axis = axes[feature.axis];
  assert.ok(axis !== undefined, feature.label + ' · ось сечения');
  const separation = feature.centres
    ? (two.min[axis] + two.max[axis] - one.min[axis] - one.max[axis]) / 2
    : two.min[axis] - one.max[axis];
  interval(separation, feature.distance, feature.label + ' · расстояние');
  for (const [key, value] of Object.entries(feature.overlap ?? {})) {
    const cross = axes[key];
    interval(Math.min(one.max[cross], two.max[cross]) - Math.max(one.min[cross], two.min[cross]),
      value, feature.label + ' · нахлёст по ' + key.toUpperCase());
  }
  for(const [key,value] of Object.entries(feature.overlapFraction??{})){
    const cross=axes[key], intersection=Math.max(0,Math.min(one.max[cross],two.max[cross])-Math.max(one.min[cross],two.min[cross]));
    interval(intersection/Math.min(one.size[cross],two.size[cross]),value,feature.label+' · доля нахлёста по '+key.toUpperCase());
  }
  return { distance: separation };
}

function inspectBankPosition(scene, feature) {
  const parts=choose(scene,feature.selector);
  interval(parts.length,feature.count,feature.label+' · количество тел');
  const bank=span(choose(scene,feature.bank)),anchor=span(choose(scene,feature.edgeAnchor));
  const axis=bank.size[0]>=bank.size[2]?0:2;
  assert.ok(bank.size[axis]>60,feature.label+' · нет измеримого фасадного ряда');
  const middle=(anchor.min[axis]+anchor.max[axis])/2;
  const first=Math.abs(middle-bank.min[axis]),last=Math.abs(middle-bank.max[axis]);
  assert.ok(Math.abs(first-last)>bank.size[axis]*.16,feature.label+' · направление от угла неоднозначно');
  return parts.map(part=>{
    const centre=(part.min[axis]+part.max[axis])/2;
    const fraction=first<last?(centre-bank.min[axis])/bank.size[axis]:(bank.max[axis]-centre)/bank.size[axis];
    interval(fraction,feature.fraction,feature.label+' · '+part.name);
    return {part:part.id,fraction,axis:axis===0?'x':'z',from:first<last?'min':'max'};
  });
}

function inspectSinkFaucet(scene,feature){
  const fittings=choose(scene,feature.selector), bowls=choose(scene,feature.bowl);
  assert.equal(fittings.length,1,feature.label+' · нужен один смеситель');
  assert.equal(bowls.length,1,feature.label+' · нужна рабочая чаша');
  const [fitting]=fittings,[bowl]=bowls;
  assert.ok(fitting.groupId&&fitting.groupId===bowl.groupId,feature.label+' · смеситель привязан к чаше');
  assert.ok(fitting.geometry?.kind==='extrusion'&&fitting.geometry.contours[0]?.filter(segment=>segment.type==='arc').length>=2,
    feature.label+' · нужен действительный дугообразный излив');
  interval(sizeOn(fitting,1),feature.height,feature.label+' · высота');
  assert.ok(Math.abs(fitting.min[1]-bowl.max[1])<=.15,feature.label+' · основание не на уровне столешницы');
  for(const axis of [0,2])assert.ok(Math.min(fitting.max[axis],bowl.max[axis])-Math.max(fitting.min[axis],bowl.min[axis])>9,
    feature.label+' · излив не выходит над чашей');
  return {part:fitting.id,bowl:bowl.id,height:sizeOn(fitting,1)};
}

function inspectCornerNiche(scene,feature){
  const shell=choose(scene,feature.shell),selected=new Set(shell.map(part=>part.moduleId));
  assert.equal(selected.size,1,feature.label+' · нужна одна отдельная ниша');
  const niche=span(shell),bank=span(choose(scene,feature.bank)),anchor=span(choose(scene,feature.edgeAnchor));
  const along=bank.size[0]>=bank.size[2]?0:2,normal=along===0?2:0;
  const mid=(anchor.min[along]+anchor.max[along])/2;
  const fromMin=Math.abs(mid-bank.min[along])<Math.abs(mid-bank.max[along]);
  assert.ok(Math.abs((fromMin?niche.min[along]:niche.max[along])-(fromMin?bank.min[along]:bank.max[along]))<bank.size[along]*.055,
    feature.label+' · ниша стоит на другом краю');
  const sides=shell.filter(part=>part.role==='side-l'||part.role==='side-r').sort((a,b)=>a.min[along]-b.min[along]);
  const top=shell.find(part=>part.role==='top'),base=shell.find(part=>part.role==='bottom'),back=shell.find(part=>part.role==='back');
  assert.ok(sides.length===2&&top&&base&&back,feature.label+' · нужны обе боковины, верх, опора и задник');
  const [l,r]=[sides[0].max[along],sides[1].min[along]], y0=base.max[1],y1=top.min[1];
  interval(r-l,feature.clearWidth,feature.label+' · ширина просвета');
  interval(y1-y0,feature.clearHeight,feature.label+' · высота просвета');
  assert.ok(niche.size[normal]-sizeOn(back,normal)>260,feature.label+' · недостаточная глубина');
  const near=Math.abs(back.min[normal]-niche.min[normal])>Math.abs(niche.max[normal]-back.max[normal])?niche.min[normal]:niche.max[normal];
  const intersects=(part,axis,min,max)=>Math.min(part.max[axis],max)-Math.max(part.min[axis],min)>.2;
  assert.ok(!bodies(scene).some(part=>intersects(part,along,l+4,r-4)&&intersects(part,1,y0+4,y1-4)&&
    intersects(part,normal,near-14,near+14)),feature.label+' · проём перекрыт');
  const upper=choose(scene,feature.upper).filter(part=>part.min[1]>=top.max[1]-.2&&part.min[1]-top.max[1]<18&&
    Math.min(r,part.max[along])-Math.max(l,part.min[along])>(r-l)*.84);
  assert.equal(upper.length,1,feature.label+' · нужен короткий верхний фасад');
  interval(sizeOn(upper[0],1),feature.upperHeight,feature.label+' · высота верхнего фасада');
  assert.equal(scene.motions?.filter(motion=>motion.kind==='door'&&motion.tracks.some(track=>
    track.type==='hinge'&&track.partIds.includes(upper[0].id))).length,1,feature.label+' · верхний фасад должен открываться');
  return {width:r-l,height:y1-y0,depth:niche.size[normal]-sizeOn(back,normal),upper:upper[0].id};
}

function inspectIslandScreen(scene,feature){
  const screens=choose(scene,feature.selector),tops=choose(scene,feature.worktop),cooktops=choose(scene,feature.hob);
  assert.equal(screens.length,1,feature.label+' · одна вертикальная панель');
  assert.equal(tops.length,1,feature.label+' · опорная столешница острова');
  const [screen]=screens,[top]=tops;
  assert.ok(cooktops.length>=1,feature.label+' · отдельная варочная панель');
  const sizes=[sizeOn(screen,0),sizeOn(screen,2)].sort((a,b)=>a-b),height=sizeOn(screen,1);
  interval(height,feature.height,feature.label+' · высота выступа');
  interval(sizes[1]/height,feature.aspect,feature.label+' · пропорции вертикальной плоскости');
  interval(sizes[0],feature.thickness,feature.label+' · толщина');
  assert.ok(Math.abs(screen.min[1]-top.max[1])<=.11,feature.label+' · основание в плоскости своей столешницы');
  assert.ok([0,2].every(axis=>screen.min[axis]>=top.min[axis]&&screen.max[axis]<=top.max[axis]),feature.label+' · панель выходит за остров');
  assert.ok(!cooktops.some(part=>[0,2].every(axis=>Math.min(screen.max[axis],part.max[axis])-Math.max(screen.min[axis],part.min[axis])>.2)),
    feature.label+' · панель перекрывает зоны варочной');
  return {part:screen.id,width:sizes[1],height,thickness:sizes[0],worktop:top.id};
}

function inspectTallFrontStock(scene, feature) {
  const crown = choose(scene, feature.glazing);
  assert.ok(crown.length, feature.label + ' · ряд остекления не найден');
  const normal = [0,2].find(axis=>crown.every(part=>sizeOn(part,axis)<30));
  assert.ok(normal!==undefined, feature.label + ' · плоскость остекления не определена');
  const along = normal===0 ? 2 : 0;
  const glass = span(crown);
  const plane = (glass.min[normal]+glass.max[normal])/2;
  const paneIds = new Set(crown.map(part=>part.id));
  const opaque = choose(scene, {roles:['front','drawer-front','fixed-fascia']}).filter(part=>
    !paneIds.has(part.id) && sizeOn(part,normal)<60 && part.max[1]<glass.min[1]+1 &&
    Math.min(part.max[along],glass.max[along])-Math.max(part.min[along],glass.min[along])>.5 &&
    Math.abs((part.min[normal]+part.max[normal])/2-plane)<=feature.maxOffsetMm);
  assert.ok(opaque.length>=feature.minFields, feature.label + ' · слишком мало физических полей под остеклением');
  const intervals = opaque.map(part=>[Math.max(part.min[along],glass.min[along]),Math.min(part.max[along],glass.max[along])])
    .sort((left,right)=>left[0]-right[0]);
  let covered = 0, right = glass.min[along];
  for (const [start,end] of intervals) {
    covered += Math.max(0,end-Math.max(start,right));
    right = Math.max(right,end);
  }
  assert.ok(covered/sizeOn(glass,along)>=feature.minWidthFraction, feature.label + ' · охват ряда под остеклением');
  const materials = new Map(scene.materials.map(item=>[item.id,item]));
  return opaque.map(part=>{
    const finish = materials.get(part.materialId), base = materials.get(finish?.baseMaterialId)??finish;
    assert.equal(base?.kind,'front',feature.label+' · плитная основа '+part.name);
    assert.deepEqual(base.panelLayers,feature.layers,feature.label+' · основа и обе поверхности '+part.name);
    assert.ok(finish.texture?.image,feature.label+' · шпон отсутствует в фактической отделке '+part.name);
    interval(sizeOn(part,normal),feature.thickness,feature.label+' · толщина '+part.name);
    return {part:part.id,stock:base.id,thickness:sizeOn(part,normal),layers:base.panelLayers};
  });
}

function inspectSlots(scene, feature) {
  const axis = axes[feature.axis];
  assert.ok(axis !== undefined, feature.label + ' · ось');
  const centers = choose(scene, feature.selector).map(part => (part.min[axis] + part.max[axis]) / 2).sort((a, b) => a - b);
  const bands = [];
  for (const center of centers) {
    const band = bands.at(-1);
    if (band && Math.abs(center - band.start) <= (feature.tolerance ?? millimetreTolerance)) band.count++;
    else bands.push({ start: center, count: 1 });
  }
  assert.deepEqual(bands.map(band => band.count), feature.counts, feature.label + ' · распределение');
  if (feature.spacing) for (let i = 1; i < bands.length; i++) {
    interval(bands[i].start - bands[i - 1].start, feature.spacing, feature.label + ' · межосевой шаг');
  }
  return bands;
}

export function verifyReferenceFeatures(scene, features = []) {
  return features.map(feature=>{
    if(feature.type==='parts')return {label:feature.label,checked:inspectParts(scene,feature)};
    if(feature.type==='motion')return {label:feature.label,checked:inspectMotion(scene,feature)};
    if(feature.type==='relation')return {label:feature.label,checked:inspectRelation(scene,feature)};
    if(feature.type==='slots')return {label:feature.label,checked:inspectSlots(scene,feature)};
    if(feature.type==='sections')return {label:feature.label,checked:inspectSections(scene,feature)};
    if(feature.type==='protrusion')return {label:feature.label,checked:inspectProtrusion(scene,feature)};
    if(feature.type==='seams')return {label:feature.label,checked:inspectSeams(scene,feature)};
    if(feature.type==='frontage')return {label:feature.label,checked:inspectFrontage(scene,feature)};
    if(feature.type==='bank-position')return {label:feature.label,checked:inspectBankPosition(scene,feature)};
    if(feature.type==='sink-faucet')return {label:feature.label,checked:inspectSinkFaucet(scene,feature)};
    if(feature.type==='corner-niche')return {label:feature.label,checked:inspectCornerNiche(scene,feature)};
    if(feature.type==='island-screen')return {label:feature.label,checked:inspectIslandScreen(scene,feature)};
    if(feature.type==='tall-front-stock')return {label:feature.label,checked:inspectTallFrontStock(scene,feature)};
    assert.fail('Unknown reference criterion: '+feature.type);
  });
}
