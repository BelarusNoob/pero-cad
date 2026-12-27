import { Euler, Matrix4 } from 'three'

function angles(matrix) {
  const {x, y, z} = new Euler().setFromRotationMatrix(matrix)
  return [x, y, z]
}

// Поворачиваем весь корпус вокруг Y, включая накладные детали и оси петель.
// На левом боку локальная X идёт от сидящего к тылу, на правом наоборот.
export function turnCabinet(spec, unit, left, rear) {
  const [w, , d] = spec.size
  const sign = left ? 1 : -1
  const point = ([x, y, z]) => [left ? z : w - z, y, left ? d - x : rear + x]
  const turn = new Matrix4().makeRotationY(sign * Math.PI / 2)
  for (const part of unit.parts) {
    const local = new Matrix4().makeRotationFromEuler(new Euler(...(part.rotation ?? [0, 0, 0])))
    spec.parts.push({...part, center: point(part.center), rotation: angles(local.premultiply(turn))})
  }
  for (const m of unit.motions) {
    if (m.kind === 'hinge') spec.motions.push({...m, pivot: point(m.pivot)})
    else spec.motions.push({...m, delta: [sign * m.delta[2], 0, 0]})
  }
}

export const splayedWidth = 204

export function splayed(spec, id, x, height, depth) {
  if (depth < 240 || height < 240) throw new Error('Для desk.support = splayed нужны глубина и высота под столешницей от 240 мм')
  const left = id === 'left'
  const jointX = x + (left ? splayedWidth - 40 : 40)
  const jointY = height * 0.65
  const jointZ = depth / 2
  const material = 'support'
  spec.materials[material] = {color: spec.materials.base.color, texture: 'metal'}
  spec.parts.push({id: id + '.joint', name: 'Узел опоры', center: [jointX, jointY, jointZ],
    size: [58, 76, 110], material, radius: 5})

  // Локальная Z призмы направлена вверх. Горизонтальные срезы стойки
  // прилегают к полу, узлу и нижней плоскости столешницы без нахлёста.
  for (const upper of [false, true]) for (const sign of [-1, 1]) {
    const dx = (left ? -1 : 1) * (splayedWidth - 84)
    const dz = sign * (jointZ - 48 - 29)
    const run = Math.hypot(dx, dz)
    const low = upper ? jointY + 38 : 0
    const high = upper ? height : jointY - 38
    const half = (high - low) / 2
    const end = upper ? 14 : 9
    const extent = run + 17 + end
    const a = -extent / 2, b = extent / 2
    const y = upper ? half : -half
    const rotation = new Matrix4().makeRotationY(-Math.atan2(dz, dx)).multiply(new Matrix4().makeRotationX(-Math.PI / 2))
    const offset = (17 - end) / (2 * run)
    spec.parts.push({
      id: id + (upper ? '.upper' : '.lower') + (sign > 0 ? '.front' : '.back'),
      name: upper ? 'Верхняя стойка' : 'Нижняя стойка', material, shape: 'prism',
      center: [jointX + dx * (0.5 - offset), low + half, jointZ + sign * 29 + dz * (0.5 - offset)],
      size: [extent, 26, high - low], rotation: angles(rotation),
      outline: [[a, -y], [a + 34, -y], [b, y], [b - 2 * end, y]]
    })
  }
}
