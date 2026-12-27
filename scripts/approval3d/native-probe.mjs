import { createHash } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'

const integer = Number.isSafeInteger
const finite = Number.isFinite
const array = Array.isArray
const count = items => array(items) ? items.length : 0
const string = v => typeof v === 'string'
const bool = v => typeof v === 'boolean'
const scalar = v => string(v) || finite(v) || bool(v)
const vector = (v, n = 3) => array(v) && v.length === n && v.every(finite)
const unit = v => vector(v) && Math.abs(Math.hypot(...v) - 1) < 1e-6
const axes = ['x_global', 'y_global', 'z_global']

function validFrame(frame) {
  return vector(frame?.origin_global) && axes.every((k, i) => unit(frame[k]) && axes.slice(0, i).every(other =>
    Math.abs(frame[k].reduce((s, v, j) => s + v * frame[other][j], 0)) < 1e-6))
}

// Допуск только для проверки вычисления координат. Снимки сравниваются без округления.
function transformed(frame, local, global, normal) {
  return vector(local) && vector(global) && global.every((v, j) => {
    const start = normal ? 0 : frame.origin_global[j]
    return Math.abs(v - local.reduce((s, x, i) => s + x * frame[axes[i]][j], start)) < 1e-6
  })
}

function validHole(row, h, i) {
  return h?.index === i && h.owner_uid === row.uid && h.owner_path === row.path &&
    finite(h.diameter) && h.diameter > 0 && finite(h.depth) && h.depth > 0 && [1, 2].includes(h.drill_mode_code) &&
    unit(h.direction_local) && unit(h.direction_global) && validFrame(row.frame) &&
    transformed(row.frame, h.position_local, h.position_global, false) &&
    transformed(row.frame, h.direction_local, h.direction_global, true)
}

function contour(c, empty = false, depth = 0) {
  if (depth > 64 || !array(c?.elements)) return false
  if (!c.elements.length) return empty
  if (!vector(c.min, 2) || !vector(c.max, 2) || !finite(c.width) || !finite(c.height)) return false
  return c.elements.every((e, i) => {
    if (e?.index !== i || !finite(e.length) || e.length <= 0) return false
    if (e.kind === 'list') return contour(e.contour, false, depth + 1)
    if (['line', 'arc'].includes(e.kind) && !(vector(e.start, 2) && vector(e.end, 2))) return false
    if (e.kind === 'line') return true
    if (!vector(e.center, 2) || !bool(e.dir)) return false
    return e.kind === 'arc' || (e.kind === 'circle' && finite(e.radius) && e.radius > 0) ||
      (e.kind === 'ellipse' && [e.major_radius, e.minor_radius, e.angle].every(finite))
  })
}

function validButt(row, b, i) {
  return b?.index === i && integer(b.elem_index) && !!row.contour?.elements?.[b.elem_index] &&
    string(b.material) && !!b.material.trim() && scalar(b.sign) && bool(b.clip_panel) &&
    integer(b.cut_index) && [b.thickness, b.width, b.allowance, b.overhung].every(finite)
}

function validCut(row, c, i) {
  return c?.index === i && c.panel_uid === row.uid && scalar(c.sign) && string(c.name) &&
    integer(c.cut_type_code) && integer(c.cut_mode_code) && finite(c.thickness_parameter) &&
    contour(c.profile) && contour(c.trajectory, true)
}

// Эти свойства бывают недоступны на непрофильных объектах БАЗИС 10.6.
// В частности, отсутствие Holes у панели не означает ноль отверстий.
function knownGap(row, key, reason) {
  if (key === 'IsFastener' && row.is_list && row.is_fastener === null)
    return reason === 'unavailable' || reason === 'invalid_boolean'
  if (reason !== 'unavailable') return false
  return (key === 'Holes' && row.holes === null && row.type !== 'hole_owner') ||
    (key === 'AsPanel' && row.type !== 'panel') ||
    (key === 'MaterialName' && row.is_list && row.material === null)
}

function inspect(snapshot, issue) {
  const classes = new Map()
  const rows = new Map(), paths = new Map(), children = new Map()
  const summary = { objects: snapshot.objects.length, panels: 0, butts: 0, cuts: 0, holes: 0, holeOwners: 0,
    panelsWithoutHolesAccess: 0, unavailableHoleLists: 0, unavailableFastenerFlags: 0,
    invalidFastenerFlags: 0, compoundFasteners: 0 }
  for (const row of snapshot.objects) {
    const {uid, type, path, parent_path: parent} = row
    if (!integer(uid) || uid < 1 || rows.has(uid) || paths.has(path)) throw new Error('Неоднозначный объект.')
    const index = children.get(parent) ?? 0
    const owner = paths.get(parent)
    const linked = parent === null ? row.parent_uid === null && row.native_parent_uid === undefined :
      owner?.is_list === true && owner.uid === row.parent_uid && owner.uid === row.native_parent_uid
    if (!linked || path !== (parent === null ? String(index) : parent + '/' + index)) issue('parent', uid)
    children.set(parent, index + 1)
    paths.set(path, row)
    rows.set(uid, row)
    if (!vector(row.position) || !validFrame(row.frame) || !vector(row.bounds?.min) || !vector(row.bounds?.max) ||
      row.bounds.min.some((v, i) => v > row.bounds.max[i])) issue('frame', uid)
    const panel = type === 'panel'
    const expected = row.is_list ? (row.is_fastener ? 'compound_fastener' : 'list') :
      panel ? 'panel' : count(row.holes) ? 'hole_owner' : 'object'
    if (expected !== type || !bool(row.is_list) || !string(row.name) || !scalar(row.art_pos) ||
        !(string(row.material) || (row.material === null && row.is_list))) issue('object', uid)
    if (!array(row.issues) || !row.issues.every(pair => array(pair) && pair.length === 2 && pair.every(string)))
      throw new Error('Повреждены сведения о недоступных полях.')
    const gap = (field, reason) => row.issues.some(([key, value]) => key === field && value === reason)
    if (row.is_list && !bool(row.is_fastener)) {
      summary.unavailableFastenerFlags++
      if (row.is_fastener !== null) issue('is_fastener', uid)
      else if (gap('IsFastener', 'invalid_boolean')) summary.invalidFastenerFlags++
      else if (!gap('IsFastener', 'unavailable')) issue('is_fastener', uid)
    }
    if (row.material === null && !gap('MaterialName', 'unavailable')) issue('material', uid)
    if (row.is_fastener === true) summary.compoundFasteners++
    if (row.issues.some(([key, reason]) => !knownGap(row, key, reason)))
      issue('unreadable', uid)
    const group = classes.get(type) ?? { count: 0, field_issues: {} }
    group.count++
    for (const [field, reason] of row.issues) {
      const key = field.replace(/\[\d+\]/g, '[]') + '/' + reason
      group.field_issues[key] = (group.field_issues[key] ?? 0) + 1
    }
    classes.set(type, group)
    if (row.holes === null) {
      summary.unavailableHoleLists++
      if (panel) summary.panelsWithoutHolesAccess++
      if (!gap('Holes', 'unavailable')) issue('holes', uid)
    } else if (array(row.holes)) {
      if (row.holes.length) summary.holeOwners++
      summary.holes += row.holes.length
      if (!row.holes.every((hole, i) => validHole(row, hole, i))) issue('holes', uid)
    } else issue('holes', uid)
    if (!panel) continue
    summary.panels++
    if (!string(row.material) || !row.material.trim() || !finite(row.thickness) || row.thickness <= 0 ||
        !bool(row.bent) || !contour(row.contour) ||
        (row.bent && (!integer(row.bent_direction) || !contour(row.bent_contour)))) issue('panel', uid)
    if (!array(row.butts) || !row.butts.every((b, i) => validButt(row, b, i))) issue('butts', uid)
    if (!array(row.cuts) || !row.cuts.every((c, i) => validCut(row, c, i))) issue('cuts', uid)
    summary.butts += count(row.butts)
    summary.cuts += count(row.cuts)
  }
  for (const row of rows.values()) {
    if (row.is_list && row.child_count !== (children.get(row.path) ?? 0)) issue('children', row.uid)
  }
  if (!equal(snapshot.classes, Object.fromEntries(classes))) issue('classes')
  if (summary.invalidFastenerFlags) issue('is_fastener', undefined, 'native_fastener_flag')
  if (!summary.panels || snapshot.root_count !== children.get(null) || snapshot.panel_count !== summary.panels ||
      snapshot.object_count !== summary.objects || snapshot.hole_count !== summary.holes ||
      snapshot.hole_owner_count !== summary.holeOwners || snapshot.butt_count !== summary.butts ||
      snapshot.cut_count !== summary.cuts || snapshot.compound_fastener_count !== summary.compoundFasteners)
    issue('totals')
  // Порядок значений общий с файловым чтением B3D. Некорректные векторы уже отмечены выше.
  const tuples = [...rows.values()].map(row => {
    const panel = row.type === 'panel'
    const holes = array(row.holes) ? row.holes.map(h => {
      if (!vector(h?.position_local) || !vector(h?.direction_local)) return null
      return [h.diameter, h.depth, h.drill_mode_code, ...h.position_local, ...h.direction_local]
    }) : []
    return [row.uid, panel ? 1 : 0, count(row.butts), count(row.cuts), holes.length,
      row.parent_uid ?? null, panel ? row.thickness : null, panel ? row.material : null, holes]
  })
  tuples.sort((a, b) => a[0] - b[0])
  const identity = createHash('sha256').update(JSON.stringify(tuples)).digest('hex')
  return {rows, summary, identity}
}

const fields = ['type', 'path', 'parent_path', 'parent_uid', 'native_parent_uid', 'name', 'art_pos', 'is_list',
  'child_count', 'is_fastener', 'position', 'bounds', 'frame', 'material', 'holes', 'thickness', 'bent',
  'contour', 'bent_direction', 'bent_contour', 'butts', 'cuts', 'issues']

export function compareSnapshots(before, after, material) {
  const findings = []
  let differences = 0, issues = 0
  function report(code, uid, field) {
    if (findings.length < 50) findings.push({ code, uid: integer(uid) && uid > 0 ? uid : undefined, field })
  }
  function issue(field, uid, code = 'native_incomplete') {
    issues++
    report(code, uid, field)
  }
  const a = inspect(before, issue), b = inspect(after, issue)
  for (const uid of new Set([...a.rows.keys(), ...b.rows.keys()])) {
    const prev = a.rows.get(uid), next = b.rows.get(uid)
    if (!prev || !next) {
      differences++
      report(prev ? 'native_missing' : 'native_added', uid)
      continue
    }
    for (const field of fields) {
      if (field === 'material' && material?.uid === uid && prev.type === 'panel' && next.type === 'panel') continue
      if (!equal(prev[field], next[field])) {
        differences++
        report('native_changed', uid, field)
      }
    }
  }
  if (material) {
    const prev = a.rows.get(material.uid), next = b.rows.get(material.uid)
    if (prev?.type !== 'panel' || next?.type !== 'panel' ||
      prev.material === material.expected || next.material !== material.expected) {
      differences++
      report('native_material', material.uid, 'material')
    }
  }
  return { before: a.summary, after: b.summary, differences, issues, findings,
    identity: { before: a.identity, after: b.identity },
    physicalDrillingVerified: false, connectionsVerified: false, releaseAllowed: false }
}
