import { ShapeUtils, Vector2, Vector3 } from 'three'

function side(a, b, c) {
  return Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]))
}

function crosses(a, b, c, d) {
  if ([0, 1].some(i => Math.max(a[i], b[i]) < Math.min(c[i], d[i]) || Math.max(c[i], d[i]) < Math.min(a[i], b[i]))) {
    return false
  }
  return side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0
}

export function validOutline({size, outline}) {
  if (!outline) return false
  for (const [axis, extent] of [[0, size[0]], [1, size[2]]]) {
    const values = outline.map(p => p[axis])
    if (Math.abs(Math.min(...values) + extent / 2) > 0.001 || Math.abs(Math.max(...values) - extent / 2) > 0.001) return false
  }
  const n = outline.length
  for (let i = 0; i < n; i++) {
    const a = outline[i], b = outline[(i + 1) % n]
    if (a[0] === b[0] && a[1] === b[1]) return false
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      if (crosses(a, b, outline[j], outline[(j + 1) % n])) return false
    }
  }
  return Math.abs(ShapeUtils.area(outline.map(p => new Vector2(...p)))) > 0.001
}

export function prismBounds(part, matrix, bounds) {
  const half = part.size[1] / 2
  bounds.makeEmpty()
  for (const [x, z] of part.outline) {
    for (const y of [-half, half]) bounds.expandByPoint(new Vector3(x, y, z).applyMatrix4(matrix))
  }
}

// У вогнутого контура пустые углы охватывающей коробки не являются препятствиями.
// В горизонтальной плоскости проверяем треугольники контура методом разделяющих осей.
function footprints({part, matrix}) {
  const x = part.size[0] / 2, z = part.size[2] / 2
  const outline = part.outline ?? [[-x, -z], [x, -z], [x, z], [-x, z]]
  const points = outline.map(([x, z]) => {
    const p = new Vector3(x, 0, z).applyMatrix4(matrix)
    return new Vector2(p.x, p.z)
  })
  if (!part.outline) return [points]
  return ShapeUtils.triangulateShape(points, []).map(ids => ids.map(i => points[i]))
}

function separated(a, b) {
  return a.some((p, i) => {
    const q = a[(i + 1) % a.length]
    const axis = new Vector2(q.y - p.y, p.x - q.x).normalize()
    const pa = a.map(v => v.dot(axis)), pb = b.map(v => v.dot(axis))
    return Math.max(...pa) <= Math.min(...pb) + 0.001 || Math.max(...pb) <= Math.min(...pa) + 0.001
  })
}

export function planarContact(a, b) {
  if ([a, b].some(s => Math.abs(s.matrix.elements[5]) < 1 - 1e-10)) return undefined
  const first = footprints(a), second = footprints(b)
  return first.some(p => second.some(q => !separated(p, q) && !separated(q, p)))
}
