import { buildCabinet, rotateY, yawMatrix } from '@bazis/geometry';
import { libraryInstance } from './library.js';
import { profileSolid } from './product-profile.js';
import { applySceneEdits, sceneBounds } from './scene-edits.js';
import { tintTonalPulls } from './facade-tonal-profile.js';
import type { FurnitureModule } from '@bazis/domain';
import { addBarPull, addHangers, addRunnerPair, type Hardware } from './cabinet-hardware.js';
import { framedPanelBounds, geometryBounds, identity, multiplyRotation, unitQuaternion } from './frames.js';
import { frontMilling, validateMilling, validatePath } from './milling.js';
import { insetDoorFit } from './inset-doors.js';
import { attachMotions, diagnoseMotions } from './motion.js';
import { validateMeridian } from './turned.js';
import { parametricCornerOpening, roundCabinetCorners } from './front-corners.js';
import {
  area,
  axes,
  distance,
  endpoint,
  flatPoint,
  inLoop,
  outline,
  rectangle,
  roundedRect,
  sample,
  transformPath,
} from './contours.js';
import {
  material,
  materialOptions,
  modelError,
  resolveEdgeMaterial,
  resolveBackMaterial,
  webSpecSchema,
  type Edge,
  type Group,
  type Module,
  type Motion,
  type Plane,
  type Scene,
  type ScenePanel,
  type Solid,
  type Segment,
  type Vec2,
  type Vec3,
  type WebSpec,
} from './spec.js';

const thickness = (id: string) => material(id).thickness;
const ctx = { materials: {}, thicknessOf: thickness };
function fail(message: string): never {
  throw modelError('MODEL_INVALID', message);
}
function box(
  id: string,
  moduleId: string,
  name: string,
  role: string,
  m: string,
  plane: Plane,
  min: Vec3,
  max: Vec3,
): ScenePanel {
  return {
    id,
    moduleId,
    name,
    role,
    materialId: m,
    plane,
    min,
    max,
    edges: [],
    holes: [],
  };
}
function band(p: ScenePanel, m: string, indices: number[]): Edge[] {
  const ax = axes[p.plane][2];
  return indices.map((segmentIndex) => ({
    contourIndex: 0,
    segmentIndex,
    materialId: m,
    thickness: thickness(m),
    width: Math.max(19, p.max[ax] - p.min[ax] + 2),
  }));
}
function rectParts(m: Module): { panels: ScenePanel[] } & Hardware {
  const hardware: Hardware = { groups: [], solids: [] };
  const overhang = m.countertop ? 15 : 0;
  const coversFronts = m.topStyle === 'cover-fronts';
  const inset = m.doors ? m.insetDoors : undefined;
  if(!m.back && m.backThickness!==undefined)
    fail(m.name+' — задана толщина отсутствующей задней стенки.');
  const rear=resolveBackMaterial(m.backMaterial,m.backThickness);
  const w = m.width,
    d = m.depth - overhang,
    grid = m.shelfGrid,
    t = grid?.sideFraction ? Math.min(150,Math.max(3,Math.round(grid.sideFraction*w))) : thickness(m.boardMaterial),
    b = m.back ? rear.thickness : 0;
  const f = m.doors || m.drawers ? thickness(m.frontMaterial) : m.frontClearance ?? 0,
    top = m.countertop ? m.worktopThickness ?? thickness(m.topMaterial) : 0;
  const leftWall = m.sharedSides?.left || m.openCabinetShell?.left ? 0 : t;
  const rightWall = m.sharedSides?.right || m.openCabinetShell?.right ? 0 : t;
  const ownTop = m.sharedTop || m.openCabinetShell ? 0 : t;
  const cheeks = m.drawers || m.doors ? parametricCornerOpening(m, t) : undefined;
  const h = m.height - m.plinth - top,
    insideH = h - t - ownTop,
    carcassD = d - f - b;
  const shelfInset = m.shelfFrontInset ?? (grid ? 0 : 3);
  if((m.shelves || (grid && grid.rows.length>1)) && shelfInset>=carcassD)
    fail(m.name+' — отступ полок должен быть меньше глубины корпуса без фасадов и задней стенки.');
  if (
    material(m.boardMaterial).kind !== 'board' ||
    material(m.frontMaterial).kind !== 'front' ||
    material(m.backMaterial).kind !== 'back' ||
    material(m.edgeMaterial).kind !== 'edge'
  )
    fail(m.name + ' — проверьте назначение материалов.');
  if (insideH < 20 || carcassD < 30 || w <= leftWall + rightWall + 25)
    fail(m.name + ' — недостаточные внутренние размеры.');
  if (m.sharedTop && (m.countertop || m.topStyle || grid || m.frontCorners || inset))
    fail(m.name + ' — у отдельной общей крышки должен быть согласован стык с корпусом и фасадами.');
  if (m.openCabinetShell && (m.sharedTop || m.sharedSides || m.countertop || m.topStyle || grid || m.frontCorners || inset || m.doors || m.drawers))
    fail(m.name + ' — для открытого корпуса нужны явно построенные отделения и боковины.');
  const parallel = m.drawerLayout === 'side-by-side' && m.drawers > 1;
  if (parallel && m.partitions !== m.drawers - 1)
    fail(m.name + ' — ряду ящиков нужна отдельная секция для каждого ящика.');
  if (m.hingeSides && m.hingeSides.length !== m.doors)
    fail(m.name + ' — задайте сторону петель для каждой дверцы.');
  if (m.doorPullPositions && (!m.frontHandle || m.doorPullPositions.length!==m.doors))
    fail(m.name+' — у каждой дверцы должна быть одна привязка ручки.');
  if (inset && (m.drawers || m.frontCorners || m.sharedSides?.left || m.sharedSides?.right || coversFronts ||
      m.countertop || (m.doorAngle??90)>90 || (inset.trim && material(inset.trim.materialId).kind==='edge')))
    fail(m.name+' — для вкладных створок нужен отдельный прямоугольный проём, угол до 90° и объёмный материал канта.');
  if (cheeks && m.countertop) fail(m.name + ' — для отдельной столешницы нужно согласовать стык с радиусной облицовкой.');
  const doorLeaves = inset && insetDoorFit(m,t,f,inset);
  const mod: FurnitureModule = {
    id: m.id as FurnitureModule['id'],
    name: m.name,
    category: 'web',
    template: 'cabinet',
    placement: { translation: [0, 0, 0], yaw: 0 },
    dimensions: { widthMm: w, heightMm: h, depthMm: d - (m.doors || m.drawers ? 0 : f) },
    carcass: { materialId: m.boardMaterial, thicknessMm: t },
    back: {
      mode: m.back ? 'overlay' : 'none',
      recessMm: 0,
      thicknessMm: b,
      materialId: rear.id,
    },
    facade: {
      mode: inset ? 'inset' : m.doors || m.drawers ? 'overlay' : 'none',
      count: m.doors || m.drawers,
      materialId: m.frontMaterial,
    },
  };
  const mayBand = (id: string) => m.edgeBanding ?? !id.includes('-enamel-');
  const basic = buildCabinet(mod, ctx).panels.filter(raw =>
    !(raw.id === m.id + '/side-l' && !leftWall || raw.id === m.id + '/side-r' && !rightWall || raw.id === m.id + '/top' && !ownTop)).map((raw) => {
    const role = raw.id.substring(m.id.length + 1);
    const plane: Plane = role.startsWith('side')
      ? 'yz'
      : role === 'back'
        ? 'xy'
        : 'xz';
    const shift = (v: Vec3): Vec3 => [v[0], v[1] + m.plinth, v[2] + (inset?0:f)];
    const p = box(
      raw.id,
      m.id,
      raw.name,
      role,
      raw.materialId,
      plane,
      shift(raw.min),
      shift(raw.max),
    );
    if (role==='bottom' || role==='top') { p.min[0]=leftWall; p.max[0]=w-rightWall; }
    if (grid && (role==='side-l'||role==='side-r'))p.min[1]=0;
    if (m.topStyle === 'overlap' || coversFronts) {
      if ((!cheeks && role.startsWith('side')) || (coversFronts && role === 'back')) p.max[1] -= t;
      if (role === 'top') {
        p.min[0] = 0;
        p.max[0] = w;
        if (coversFronts) {
          p.min[2] = 0;
          p.max[2] = d;
        }
      }
    }
    if (role !== 'back' && mayBand(p.materialId)) p.edges = band(p, m.edgeMaterial, [0]);
    return p;
  });
  function add(
    key: string,
    name: string,
    role: string,
    mat: string,
    plane: Plane,
    min: Vec3,
    max: Vec3,
    edgeIndices: number[] = [],
  ): ScenePanel {
    const p = box(
      m.id + '/' + key,
      m.id,
      m.name + ' · ' + name,
      role,
      mat,
      plane,
      min,
      max,
    );
    if (max.some((n, i) => n - min[i] < 0.1))
      fail(p.name + ' — недостаточно места.');
    if (mayBand(mat)) p.edges = band(p, m.edgeMaterial, edgeIndices);
    basic.push(p);
    return p;
  }
  function finishFront(front: ScenePanel, assembly?: Group, position?: [number,number]) {
    if (m.frontHandle) addBarPull(hardware, front, position?{...m.frontHandle,xRatio:position[0],yRatio:position[1]}:m.frontHandle, assembly?.id);
    if (!m.frontMilling) return;
    const [width, height, depth] = front.max.map((value, i) => value - front.min[i]);
    front.milling = frontMilling(m.frontMilling, width, height, depth, front.name);
    validateMilling(front.milling, [rectangle(width, height)], depth, front.holes, front.name);
  }
  const bottom = m.plinth + t,
    topY = m.plinth + h;
  const apertureLeft = cheeks?.left ?? 0, apertureRight = cheeks?.right ?? w;
  const apertureWidth = apertureRight - apertureLeft;
  if (cheeks && cheeks.left > 0)
    add('corner-stile-left', 'Неподвижная стойка слева', 'fixed-fascia', m.boardMaterial, 'xy',
      [0, m.plinth, 0], [apertureLeft, topY, f]);
  if (cheeks && cheeks.right < w)
    add('corner-stile-right', 'Неподвижная стойка справа', 'fixed-fascia', m.boardMaterial, 'xy',
      [apertureRight, m.plinth, 0], [w, topY, f]);
  const frontTop = topY - (coversFronts ? t : 0) - 2;
  const drawerHeight = m.drawers
    ? m.doors || m.shelves
      ? Math.min(insideH * 0.52, (parallel ? 1 : m.drawers) * 210)
      : insideH
    : 0;
  const drawerTop = bottom + drawerHeight;
  const dividerStart = m.drawers && !parallel ? drawerTop : bottom;
  if (grid) {
    if (m.drawers || m.doors || m.partitions || m.shelves) fail(m.name+' — наполнение открытых рядов задано дважды.');
    const endT = grid.endFraction ? Math.min(150,Math.max(3,Math.round(grid.endFraction*m.height))) : t;
    const floorT = grid.bottomFraction ? Math.min(150,Math.max(3,Math.round(grid.bottomFraction*m.height))) : endT;
    const verticalT = grid.verticalFraction ? Math.max(3,Math.round(grid.verticalFraction*w)) : thickness(m.boardMaterial);
    const shelfT = grid.shelfFraction ? Math.max(3,Math.round(grid.shelfFraction*m.height)) : thickness(m.boardMaterial);
    const low=m.plinth+floorT, high=topY-endT, clearHeight=high-low, clearWidth=w-leftWall-rightWall;
    const floorPanel=basic.find(p=>p.role==='bottom'), ceilingPanel=basic.find(p=>p.role==='top');
    if(!floorPanel || !ceilingPanel)fail(m.name+' — отсутствуют детали корпуса стеллажа.');
    floorPanel!.max[1]=low; ceilingPanel!.min[1]=high;
    let above = high;
    for(const [r,row] of grid.rows.entries()){
      const last = r===grid.rows.length-1;
      const center = high-clearHeight*row.bottom;
      const below = last ? low : center+shelfT/2;
      if(!last)add('cross-shelf-'+(r+1),'Горизонтальная полка '+(r+1),'shelf',m.boardMaterial,'xz',
        [leftWall,center-shelfT/2,shelfInset],[w-rightWall,below,d-b],[0]);
      if(above-below<12)fail(m.name+' — между полками недостаточно места.');
      for(const [i,fraction] of row.dividers.entries()){
        const x=leftWall+clearWidth*fraction;
        if(x-verticalT/2<=leftWall||x+verticalT/2>=w-rightWall)fail(m.name+' — стойка выходит за стенку.');
        add('row-'+(r+1)+'-divider-'+(i+1),'Ряд '+(r+1)+' · вертикальная перегородка '+(i+1),'partition',m.boardMaterial,'yz',
          [x-verticalT/2,below,0],[x+verticalT/2,above,d-b],[0]);
      }
      above=center-shelfT/2;
    }
  }
  const shelfStart = m.drawers ? drawerTop : bottom;
  const insideLeft = Math.max(leftWall, apertureLeft), insideRight = Math.min(w - rightWall, apertureRight);
  if (cheeks) addHangers(hardware, m, t, topY, d - b, d, coversFronts ? topY - t : undefined, [insideLeft, insideRight]);
  const hangerBodies = cheeks ? hardware.solids.filter(part => part.id.endsWith('/body')) : [];
  const clearW = (insideRight - insideLeft - m.partitions * t) / (m.partitions + 1);
  if (clearW < 24) fail(m.name + ' — слишком много перегородок.');
  const dividerX = (index: number) => cheeks && parallel ? apertureLeft + apertureWidth * index / m.drawers - t / 2 :
    insideLeft + clearW * index + t * (index - 1);
  const bayLeftAt = (index: number) => index === 0 ? insideLeft : dividerX(index) + t;
  const bayRightAt = (index: number) => index === m.partitions ? insideRight : dividerX(index + 1);
  for (let i = 1; i <= m.partitions; i++) {
    const x = dividerX(i);
    add(
      'divider-' + i,
      'Перегородка ' + i,
      'partition',
      m.boardMaterial,
      'yz',
      [x, dividerStart, f],
      [x + t, topY - ownTop, d - b],
      [0],
    );
  }
  const shelfSpace = topY - ownTop - shelfStart;
  const opening = (shelfSpace - m.shelves * t) / (m.shelves + 1);
  if (m.shelves && opening < 12)
    fail(m.name + ' — полки не помещаются по высоте.');
  for (let bay = 0; bay <= m.partitions; bay++)
    for (let i = 1; i <= m.shelves; i++) {
      const x = bayLeftAt(bay),
        y = shelfStart + opening * i + t * (i - 1);
      add(
        'shelf-' + bay + '-' + i,
        'Полка ' + i + (m.partitions ? ' / секция ' + (bay + 1) : ''),
        'shelf',
        m.boardMaterial,
        'xz',
        [x, y, f + shelfInset],
        [bayRightAt(bay), y + t, d - b],
        [0],
      );
    }
  const doorY = m.drawers ? drawerTop + 2 : m.plinth + 2;
  for (let i = 0; i < m.doors; i++) {
    const span = apertureWidth / m.doors;
    const opening = doorLeaves?.[i] ?? {left:apertureLeft+i*span+2,right:apertureLeft+(i+1)*span-2,bottom:doorY,top:frontTop};
    const trim = inset?.trim, rim = trim?.width??0;
    const front = add(
      'door-' + i,
      'Фасад ' + (i + 1),
      'front',
      m.frontMaterial,
      'xy',
      [opening.left+rim, opening.bottom+rim, 0],
      [opening.right-rim, opening.top-rim, f],
      trim?[]:[0, 1, 2, 3],
    );
    const assembly = m.frontHandle||trim
      ? { id: front.id + '-assembly', moduleId: m.id, name: front.name }
      : undefined;
    if (assembly) {
      hardware.groups.push(assembly);
      front.groupId = assembly.id;
    }
    if (trim && assembly) {
      const {left,right,bottom,top}=opening, width=right-left, height=top-bottom;
      const surround=add('door-'+i+'-rim','Кант створки '+(i+1),'front-trim',trim.materialId,'xy',[left,bottom,0],[right,top,f]);
      surround.contours=[rectangle(width,height),transformPath(rectangle(width-2*rim,height-2*rim),([x,y])=>[x+rim,y+rim])];
      surround.groupId=assembly.id;
    }
    finishFront(front, assembly,m.doorPullPositions?.[i]);
  }
  for (let i = 0; i < m.drawers; i++) {
    const row = parallel ? drawerHeight : drawerHeight / m.drawers;
    const y = bottom + (parallel ? 0 : i * row);
    const boxSpec = m.drawerBox, runner = boxSpec?.runner;
    const boxMaterial = boxSpec?.materialId ?? m.boardMaterial;
    const floorMaterial = boxSpec?.bottomMaterialId ?? m.backMaterial;
    const wall = thickness(boxMaterial), floor = thickness(floorMaterial);
    if (material(boxMaterial).kind !== 'board' ||
        !['back', 'board'].includes(material(floorMaterial).kind))
      fail(m.name + ' — для коробки и дна выберите плитный материал.');
    const customBox = Boolean(boxSpec) || parallel;
    const bottomInset = boxSpec?.bottomInset ?? (runner ? 13 : 0);
    const bayLeft = parallel ? bayLeftAt(i) : insideLeft;
    const bayRight = parallel ? bayRightAt(i) : insideRight;
    const movento = runner?.family === 'blum-movento';
    if (movento && (wall < 12 || wall > 16 || boxSpec?.sideClearance !== undefined))
      fail(m.name + ' — для MOVENTO задайте боковины 12–16 мм. Ширина коробки определяется световым проёмом.');
    const clearance = movento ? (42 - 2 * wall) / 2 : boxSpec?.sideClearance ?? 13;
    const [x0, x1] = [bayLeft + clearance, bayRight - clearance];
    const z0 = f + (customBox ? 0 : 4);
    const z1 = runner ? z0 + runner.nominalLength - (movento ? 10 : 0) : d - b - 16;
    const wallBottom = y + 6;
    const aboveBox = hangerBodies.filter(part => x0 < part.max[0] && x1 > part.min[0] && z1 > part.min[2] &&
      z0 < part.max[2] && wallBottom < part.max[1]);
    const hangerClearance = Math.min(Infinity, ...aboveBox.map(part => part.min[1] - wallBottom - 2));
    const boxHeight = boxSpec?.height ?? Math.min(row - 30, 234, hangerClearance);
    if (boxHeight > hangerClearance)
      fail(m.name + ' — заданная высота выдвижной коробки пересекает задний навес.');
    const requiredDepth = runner ? runner.nominalLength + 3 + (runner.sideStabilizer ? 12 : 0) : 0;
    const articleLength = /^760H(\d{3})0S$/i.exec(runner?.article ?? '')?.[1];
    if (runner && (d - b - z0 < requiredDepth || (runner.travel ?? 0) > runner.nominalLength ||
        (movento && articleLength && Number(articleLength) !== runner.nominalLength)))
      fail(m.name + ' — проверьте монтажную глубину, ход и номинал направляющих.');
    if (runner && bottomInset < 10)
      fail(m.name + ' — оставьте место под скрытыми направляющими.');
    if (boxHeight < 34 || boxHeight > row - 6 || (customBox && bottomInset + floor > boxHeight - 10) ||
        x1 - x0 < 2 * wall + (runner ? 32 : 16) || z1 - z0 < 2 * wall + 16)
      fail(m.name + ' — ящик не помещается в проём.');
    const key = 'drawer-' + i + '-',
      label = 'Ящик ' + (i + 1) + ' · ';
    const assembly = {
      id: m.id + '/drawer-' + i,
      moduleId: m.id,
      name: 'Ящик ' + (i + 1),
      properties: { BAZIS_AUTO_ROLE: 'drawer' },
    };
    hardware.groups.push(assembly);
    const groupStart = basic.length;
    const span = parallel ? apertureWidth / m.drawers : apertureWidth;
    const faceLeft = apertureLeft + (parallel ? i * span : 0);
    const front = add(
      key + 'front',
      label + 'фасад',
      'drawer-front',
      m.frontMaterial,
      'xy',
      [faceLeft + 2, parallel || i === 0 ? m.plinth + 2 : y + 2, 0],
      [
        faceLeft + span - 2,
        (parallel || i === m.drawers - 1) && !m.doors && !m.shelves ? frontTop : Math.min(frontTop, y + row - 2),
        f,
      ],
      [0, 1, 2, 3],
    );
    finishFront(front, assembly);
    const wallTop = wallBottom + boxHeight;
    for (const [side, x] of [
      ['левая', x0],
      ['правая', x1 - wall],
    ] as const)
      add(
        key + (x === x0 ? 'left' : 'right'),
        label + side + ' боковина',
        'drawer',
        boxMaterial,
        'yz',
        [x, wallBottom, z0],
        [x + wall, wallTop, z1],
      );
    const innerFront = add(
      key + 'inner-front',
      label + 'передняя стенка',
      'drawer',
      boxMaterial,
      'xy',
      [x0 + wall, wallBottom, z0],
      [x1 - wall, wallTop, z0 + wall],
    );
    if (customBox) for (const hole of front.holes) {
      const [u, v] = hole.center.map((c, axis) => c + front.min[axis] - innerFront.min[axis]);
      const r = hole.diameter / 2;
      if (u < r || v < r || u + r > innerFront.max[0] - innerFront.min[0] || v + r > boxHeight)
        fail(innerFront.name + ' — крепление ручки выходит из коробки.');
      innerFront.holes.push({ ...hole, center: [u, v], depth: wall });
    }
    add(
      key + 'rear',
      label + 'задняя стенка',
      'drawer',
      boxMaterial,
      'xy',
      [x0 + wall, wallBottom, z1 - wall],
      [x1 - wall, wallTop, z1],
    );
    add(
      key + 'floor',
      label + 'дно',
      'drawer',
      floorMaterial,
      'xz',
      customBox ? [x0 + wall, wallBottom + bottomInset, z0 + wall] : [x0, y + 6 - floor, z0],
      customBox ? [x1 - wall, wallBottom + bottomInset + floor, z1 - wall] : [x1, y + 6, z1],
    );
    for (let part = groupStart; part < basic.length; part++) basic[part].groupId = assembly.id;
    if (runner) addRunnerPair(hardware, m, runner,
      { drawerKey: key, left: x0, right: x1, y: wallBottom, z: z0, sideThickness: wall, length: z1 - z0 });
  }
  if (m.plinth) {
    const setback=grid?(grid.baseSetbackFraction??0)*carcassD:Math.min(45,carcassD/3);
    add(
      'plinth',
      'Цоколь',
      'plinth',
      m.boardMaterial,
      'xy',
      [grid?leftWall:0, 0, setback],
      [grid?w-rightWall:w, m.plinth, setback + t],
      [0],
    );
  }
  if (!cheeks) addHangers(hardware, m, t, topY, d - b, d, coversFronts ? topY - t : undefined);
  if (top) {
    for (const part of basic)
      if (part.role !== 'plinth') {
        part.min[2] += overhang;
        part.max[2] += overhang;
      }
    for (const body of hardware.solids) {
      body.min[2] += overhang;
      body.max[2] += overhang;
      body.frame.origin[2] += overhang;
    }
    add(
      'countertop',
      'Столешница',
      'countertop',
      m.topMaterial,
      'xz',
      [0, topY, 0],
      [w, topY + top, m.depth],
      [0],
    );
  }
  return { panels: basic, ...hardware };
}
function joinRuns(panels: ScenePanel[], spec: WebSpec): void {
  for (const run of spec.sharedRuns ?? []) {
    if (new Set(run.moduleIds).size !== run.moduleIds.length)
      fail(run.name + ' — корпус повторяется.');
    const row = run.moduleIds.map((id) => {
      const module = spec.modules.find((m) => m.id === id),
        part = panels.find((p) => p.moduleId === id && p.role === run.kind);
      if (!module || !part)
        fail(run.name + ' — у корпуса отсутствует нужная деталь.');
      return { module, part };
    });
    const first = row[0],
      axis = first.module.yaw % 180 === 0 ? 0 : 2;
    row.sort((a, b) => a.part.min[axis] - b.part.min[axis]);
    for (let i = 0; i < row.length; i++) {
      const { part, module } = row[i];
      if (
        module.yaw !== first.module.yaw ||
        part.materialId !== first.part.materialId ||
        part.min.some(
          (n, j) =>
            j !== axis &&
            (Math.abs(n - first.part.min[j]) > 0.01 ||
              Math.abs(part.max[j] - first.part.max[j]) > 0.01),
        ) ||
        (i && Math.abs(part.min[axis] - row[i - 1].part.max[axis]) > 0.01)
      )
        fail(
          run.name +
            ' — общая деталь требует непрерывного прямого ряда одного сечения и материала.',
        );
    }
    const replacement = {
      ...row[0].part,
      id: run.id + '/run',
      moduleId: run.id,
      name: run.name,
      max: [...row[0].part.max] as Vec3,
    };
    replacement.max[axis] = row[row.length - 1].part.max[axis];
    for (const { part } of row) panels.splice(panels.indexOf(part), 1);
    panels.push(replacement);
  }
}
function cutWorktops(panels: ScenePanel[], spec: WebSpec): void {
  for (const m of spec.modules) {
    const openings = m.worktopOpenings ?? [];
    if (!openings.length) continue;
    const run = spec.sharedRuns?.find(
      (r) => r.kind === 'countertop' && r.moduleIds.includes(m.id),
    );
    const top = panels.find(
      (p) => p.role === 'countertop' && p.moduleId === (run?.id ?? m.id),
    );
    const carcassTop = panels.find(
      (p) => p.role === 'top' && p.moduleId === m.id,
    );
    if (!top || !carcassTop)
      fail('Вырез задан для корпуса без столешницы: ' + m.name);
    const rotation = yawMatrix(m.yaw);
    for (let i = 0; i < openings.length; i++) {
      const o = openings[i];
      if (
        o.x <= 0 ||
        o.z <= 0 ||
        o.x + o.width >= m.width ||
        o.z + o.depth >= m.depth
      )
        fail('Вырез выходит на торец столешницы: ' + m.name);
      if (
        openings
          .slice(0, i)
          .some(
            (a) =>
              o.x < a.x + a.width &&
              a.x < o.x + o.width &&
              o.z < a.z + a.depth &&
              a.z < o.z + o.depth,
          )
      )
        fail('Вырезы столешницы пересекаются.');
      for (const layer of [top, carcassTop]) {
        const width = layer.max[0] - layer.min[0],
          depth = layer.max[2] - layer.min[2];
        layer.contours ??= [rectangle(width, depth)];
        function project(pt: Vec2): Vec2 {
          const r = rotateY([pt[0] + o.x, 0, pt[1] + o.z], rotation);
          return [m.x + r[0] - layer.min[0], m.z + r[2] - layer.min[2]];
        }
        const ring = roundedRect(o.width, o.depth, o.radius)
          .reverse()
          .map((s): Segment => {
            if (s.type === 'circle') return { ...s, center: project(s.center) };
            const start = project(s.end),
              end = project(s.start);
            return s.type === 'line'
              ? { type: 'line', start, end }
              : {
                  type: 'arc',
                  start,
                  end,
                  center: project(s.center),
                  clockwise: !s.clockwise,
                };
          });
        if (
          sample(ring).some(
            ([u, v]) => u <= 0 || v <= 0 || u >= width || v >= depth,
          )
        )
          fail(
            'Вырез пересекает край верхней панели корпуса «' +
              m.name +
              '». Уточните отступ или конструкцию опоры.',
          );
        layer.contours.push(ring);
      }
    }
  }
}
function place(p: ScenePanel, m: Module): ScenePanel {
  const rotation = yawMatrix(m.yaw);
  const world = (v: Vec3): Vec3 => {
    const r = rotateY(v, rotation);
    return [r[0] + m.x, r[1] + m.y, r[2] + m.z];
  };
  const a = world(p.min),
    b = world(p.max);
  const min: Vec3 = [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.min(a[2], b[2]),
  ];
  const max: Vec3 = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.max(a[2], b[2]),
  ];
  if (m.yaw === 0) return { ...p, min, max };
  const plane =
    m.yaw === 180 || p.plane === 'xz'
      ? p.plane
      : p.plane === 'xy'
        ? 'yz'
        : 'xy';
  const [u, v, n] = axes[p.plane],
    [u2, v2, n2] = axes[plane];
  const project = (point: Vec2): Vec2 => {
    const r = world(flatPoint(p.plane, p.min, ...point, 0));
    return [r[u2] - min[u2], r[v2] - min[v2]];
  };
  const corners = rectangle(p.max[u] - p.min[u], p.max[v] - p.min[v]).map((s) =>
    project(s.start),
  );
  const w = max[u2] - min[u2],
    h = max[v2] - min[v2];
  const standard = rectangle(w, h);
  const segment = (i: number) =>
    standard.findIndex((s) =>
      [s.start, s.end].every((q) =>
        [corners[i], corners[(i + 1) % 4]].some((c) => distance(q, c) < 0.01),
      ),
    );
  const origin = project([0, 0]), U = project([1, 0]), V = project([0, 1]);
  const mirror = (U[0] - origin[0]) * (V[1] - origin[1]) - (U[1] - origin[1]) * (V[0] - origin[0]) < 0;
  const unitNormal: Vec3 = [0, 0, 0];
  unitNormal[n] = 1;
  const flipFace = rotateY(unitNormal, rotation)[n2] < 0;
  const face = (f: 'min' | 'max') => flipFace ? (f === 'min' ? 'max' : 'min') : f;
  return {
    ...p,
    plane,
    min,
    max,
    edges: p.edges.map((e) => ({
      ...e,
      segmentIndex: segment(e.segmentIndex),
    })),
    holes: p.holes.map((hole) => ({ ...hole, face: face(hole.face), center: project(hole.center) })),
    ...(p.milling ? { milling: p.milling.map((op) => ({
      ...op, face: face(op.face), path: transformPath(op.path, project, mirror),
      profile: mirror ? op.profile.map(([offset, depth]): Vec2 => [-offset, depth]) : op.profile,
    })) } : {}),
  };
}

function placeSolid(solid: Solid, module: Module): Solid {
  const angle = module.yaw * Math.PI / 360;
  const [x, y, z] = rotateY(solid.frame.origin, yawMatrix(module.yaw));
  const frame = {
    origin: [x + module.x, y + module.y, z + module.z] as Vec3,
    rotation: multiplyRotation([0, Math.sin(angle), 0, Math.cos(angle)], solid.frame.rotation),
  };
  return { ...solid, frame, ...geometryBounds(solid.geometry, frame) };
}

function customGroups(spec: WebSpec, knownModules: Set<string>): Group[] {
  const definitions = new Map((spec.groups ?? []).map((group) => [group.id, group]));
  const resolved = new Map<string, Group>(), visiting = new Set<string>();
  function resolve(id: string): Group {
    const known = resolved.get(id);
    if (known) return known;
    const definition = definitions.get(id);
    if (!definition || visiting.has(id)) fail('Неизвестная или циклическая группа: ' + id);
    visiting.add(id);
    const parent = definition.parentId ? resolve(definition.parentId) : undefined;
    const owner = definition.moduleId ?? parent?.moduleId ?? id;
    if (definition.moduleId && !knownModules.has(definition.moduleId) ||
        (parent && owner !== parent.moduleId))
      fail(definition.name + ' — родительская группа относится к другому изделию.');
    const group: Group = { ...definition, moduleId: owner };
    resolved.set(id, group);
    visiting.delete(id);
    return group;
  }
  return [...definitions.keys()].map(resolve);
}

export function compileScene(input: WebSpec): Scene {
  const spec = webSpecSchema.parse(input);
  if(spec.profiles?.length){
    if(spec.profiles.length+(spec.solids?.length??0)>5000)fail('В одной редакции поддерживается до 5000 геометрических деталей.');
    spec.solids=[...spec.solids??[],...spec.profiles.map(profileSolid)];
  }
  const ids = new Set<string>(),
    panels: ScenePanel[] = [];
  for (const x of [
    ...spec.modules,
    ...spec.panels,
    ...(spec.assemblies ?? []),
    ...(spec.sharedRuns ?? []),
    ...(spec.solids ?? []),
    ...(spec.groups ?? []),
  ]) {
    if (ids.has(x.id)) fail('Повтор идентификатора элемента: ' + x.id);
    ids.add(x.id);
  }
  if (!spec.modules.length && !spec.panels.length && !spec.assemblies?.length && !spec.solids?.length)
    fail('Проект должен содержать хотя бы одну деталь.');
  const sceneModules = [
    ...spec.modules, ...spec.panels.filter((p) => !p.groupId), ...(spec.assemblies ?? []),
    ...(spec.sharedRuns ?? []), ...(spec.solids ?? []).filter((s) => !s.groupId),
  ].map(({ id, name }) => ({ id, name }));
  const custom = customGroups(spec, new Set(sceneModules.map((m) => m.id)));
  for (const group of custom)
    if (group.id === group.moduleId) sceneModules.push({ id: group.id, name: group.name });
  const customOwners = new Map(custom.map((group) => [group.id, group.moduleId]));
  function owner(id: string, groupId?: string) {
    if (!groupId) return id;
    const moduleId = customOwners.get(groupId);
    if (!moduleId) fail('Неизвестная группа детали: ' + groupId);
    return moduleId;
  }
  const fittingIds = new Set<string>();
  for (const fitting of spec.fittings ?? []) {
    if (
      fittingIds.has(fitting.id) ||
      (fitting.moduleId && !ids.has(fitting.moduleId))
    )
      fail(
        'Неоднозначная позиция фурнитуры или неизвестный модуль: ' +
          fitting.name,
      );
    fittingIds.add(fitting.id);
  }
  const envelopes: { id: string; name: string; lo: Vec3; hi: Vec3 }[] = [];
  for (const m of spec.modules) {
    const opposite = rotateY([m.width, m.height, m.depth], yawMatrix(m.yaw)),
      origin: Vec3 = [m.x, m.y, m.z];
    const lo = origin.map((n, i) => n + Math.min(0, opposite[i])) as Vec3,
      hi = origin.map((n, i) => n + Math.max(0, opposite[i])) as Vec3;
    for (const other of envelopes)
      if (
        lo.every(
          (a, i) =>
            Math.min(hi[i], other.hi[i]) - Math.max(a, other.lo[i]) > 0.1,
        )
      )
        fail(
          'Пересекаются корпуса «' +
            m.name +
            '» и «' +
            other.name +
            '». Измените размещение модулей.',
        );
    envelopes.push({ id: m.id, name: m.name, lo, hi });
  }
  const groups = [...custom], solids: Solid[] = [];
  for (const module of spec.modules) {
    const built = rectParts(module);
    panels.push(...built.panels.map((panel) => place(panel, module)));
    groups.push(...built.groups);
    solids.push(...built.solids.map((solid) => placeSolid(solid, module)));
  }
  joinRuns(panels, spec);
  cutWorktops(panels, spec);
  for (const p of spec.panels) {
    if (material(p.materialId).kind === 'edge')
      fail('Для панели выбрана кромка вместо плиты.');
    const min: Vec3 = [p.x, p.y, p.z],
      max = flatPoint(p.plane, min, p.uSize, p.vSize, p.thickness);
    const panel = box(
      p.id + '/panel',
      owner(p.id, p.groupId),
      p.name,
      p.role,
      p.materialId,
      p.plane,
      min,
      max,
    );
    if (p.groupId) panel.groupId = p.groupId;
    let developed = p;
    if (p.bend) {
      if (p.rotation || p.plane !== 'xy' || p.thickness >= p.bend.outerRadius)
        fail(
          'Для гнутой панели укажите вертикальный гиб и наружный радиус больше толщины.',
        );
      const { outerRadius: r, startDegrees, arcDegrees } = p.bend,
        a = (startDegrees * Math.PI) / 180,
        b = ((startDegrees + arcDegrees) * Math.PI) / 180;
      const angles = [a, b];
      for (let c = Math.ceil(a / (Math.PI / 2)); (c * Math.PI) / 2 < b; c++)
        angles.push((c * Math.PI) / 2);
      const xs = angles.flatMap((v) => [
          p.x + r * Math.cos(v),
          p.x + (r - p.thickness) * Math.cos(v),
        ]),
        zs = angles.flatMap((v) => [
          p.z + r * Math.sin(v),
          p.z + (r - p.thickness) * Math.sin(v),
        ]);
      panel.min = [Math.min(...xs), p.y, Math.min(...zs)];
      panel.max = [Math.max(...xs), p.y + p.vSize, Math.max(...zs)];
      panel.bend = { center: [p.x, p.z], ...p.bend, thickness: p.thickness };
      developed = { ...p, uSize: r * (b - a) };
    }
    const loops = outline(developed);
    for (const loop of loops) {
      for (let i = 0; i < loop.length; i++) {
        const s = loop[i];
        if (
          distance(
            endpoint(s, true),
            endpoint(loop[(i + 1) % loop.length], false),
          ) > 0.01
        )
          fail(p.name + ' — контур разомкнут.');
        if (
          s.type === 'arc' &&
          (distance(s.start, s.center) < 0.01 ||
            Math.abs(distance(s.start, s.center) - distance(s.end, s.center)) >
              0.05)
        )
          fail(p.name + ' — радиус дуги задан неоднозначно.');
      }
      if (
        Math.abs(area(loop)) < 0.01 ||
        sample(loop).some(
          ([u, v]) =>
            u < -0.1 ||
            v < -0.1 ||
            u > developed.uSize + 0.1 ||
            v > developed.vSize + 0.1,
        )
      )
        fail(p.name + ' — проверьте контур и габариты.');
    }
    panel.contours = loops;
    panel.holes = p.holes;
    if (p.rotation) {
      panel.plane = 'xy';
      panel.frame = {
        origin: min, rotation: unitQuaternion(p.rotation, p.name),
        width: p.uSize, height: p.vSize, thickness: p.thickness,
      };
      Object.assign(panel, framedPanelBounds(loops, p.thickness, panel.frame));
    }
    const shape = loops.map(sample);
    for (const h of p.holes) {
      const ok = Array.from({ length: 24 }, (_, i) => {
        const a = (i * Math.PI) / 12;
        return [
          h.center[0] + (h.diameter / 2) * Math.cos(a),
          h.center[1] + (h.diameter / 2) * Math.sin(a),
        ] as Vec2;
      }).every(
        (q) => inLoop(q, shape[0]) && !shape.slice(1).some((l) => inLoop(q, l)),
      );
      if (!ok || h.depth > p.thickness + 0.001)
        fail('Отверстие выходит за пределы детали «' + p.name + '».');
    }
    if (p.band)
      panel.edges = band(
        panel,
        p.edgeMaterial,
        loops[0].map((_, i) => i),
      ).map((e) => ({ ...e, width: Math.max(19, p.thickness + 2) }));
    if (p.milling?.length) {
      const opened = validateMilling(p.milling, loops, p.thickness, p.holes, p.name);
      if (opened.size) panel.edges = panel.edges.filter(edge => (edge.contourIndex ?? 0) !== 0 || !opened.has(edge.segmentIndex));
      panel.milling = p.milling;
    }
    panels.push(panel);
  }
  for (const source of spec.solids ?? []) {
    if (material(source.materialId).kind === 'edge')
      fail(source.name + ' — выберите объёмный материал.');
    const geometry = source.geometry;
    if (geometry.kind === 'extrusion') {
      const [outer, ...cutouts] = geometry.contours;
      for (const loop of geometry.contours) {
        validatePath(loop, source.name, true);
        if (Math.abs(area(loop)) < 0.01) fail(source.name + ' — внешний или внутренний контур не имеет площади.');
      }
      const surface = sample(outer);
      if (cutouts.some((loop) => sample(loop).some((point) => !inLoop(point, surface))))
        fail(source.name + ' — внутренний контур выходит за внешний.');
    }
    if (geometry.kind === 'turned') validateMeridian(geometry.profile, source.name);
    const frame = {
      origin: [source.x, source.y, source.z] as Vec3,
      rotation: source.rotation ? unitQuaternion(source.rotation, source.name) : identity,
    };
    solids.push({
      id: source.id + '/solid', moduleId: owner(source.id, source.groupId),
      groupId: source.groupId, name: source.name, role: source.role, sku: source.sku,
      materialId: source.materialId, frame, geometry, ...geometryBounds(geometry, frame),
    });
  }
  if (spec.modules.some(module => module.frontCorners)) {
    const rounded = roundCabinetCorners(panels, solids, spec.modules);
    panels.splice(0, panels.length, ...rounded);
  }
  const used = new Set(
    [...panels.flatMap((p) => [p.materialId, ...p.edges.map((e) => e.materialId)]),
      ...solids.map((solid) => solid.materialId)],
  );
  const materialMap = new Map(
    materialOptions()
      .filter((m) => used.has(m.id))
      .map((m) => [m.id, m]),
  );
  const additions = (spec.assemblies ?? []).map(libraryInstance);
  for(const id of used)if(!materialMap.has(id))materialMap.set(id,material(id));
  const curatedMotions: Motion[] = [];
  for (const a of additions) {
    panels.push(...a.panels);
    groups.push(...(a.groups ?? []));
    solids.push(...(a.solids ?? []));
    curatedMotions.push(...(a.motions ?? []));
    for (const m of a.materials) materialMap.set(m.id, m);
  }
  if (panels.length + solids.length > 5000)
    fail('В одной редакции поддерживается до 5000 геометрических деталей.');
  const baseScene: Scene = {
    units: 'mm',
    name: spec.name,
    modules: sceneModules,
    materials: [...materialMap.values()],
    panels,
    bounds: sceneBounds([...panels, ...solids]),
    ...(groups.length ? { groups } : {}),
    ...(solids.length ? { solids } : {}),
  };
  const motions = attachMotions(baseScene, spec, curatedMotions);
  if (motions.length) baseScene.motions = motions;
  const objectEdits = spec.modules.some(module => module.frontCorners) ? spec.objectEdits?.flatMap(edit => {
    if (edit.target.kind !== 'part' || (edit.action !== 'setAppearance' && edit.action !== 'setMaterial')) return [edit];
    const prefix = edit.target.id + '/round-';
    return [edit, ...solids.filter(solid => solid.role === 'front-corner' && solid.id.startsWith(prefix))
      .map(solid => ({ ...edit, target: { kind: 'part' as const, id: solid.id } }))];
  }) : spec.objectEdits;
  const scene = tintTonalPulls(applySceneEdits(baseScene, objectEdits));
  const finalMaterials = new Map(scene.materials.map((material) => [material.id, material]));
  const usedEdges = new Set<string>();
  for (const panel of scene.panels) {
    panel.edges = panel.edges.map((edge) => {
      const actual = resolveEdgeMaterial(edge.materialId, edge.thickness, scene.materials);
      finalMaterials.set(actual.id, actual);
      usedEdges.add(actual.id);
      return edge.materialId === actual.id ? edge : { ...edge, materialId: actual.id };
    });
  }
  scene.materials = [...finalMaterials.values()].filter((material) => material.kind !== 'edge' || usedEdges.has(material.id));
  if (scene.motions?.length) {
    const warnings = diagnoseMotions(scene);
    if (warnings.length) scene.motionWarnings = warnings;
  }
  return scene;
}
