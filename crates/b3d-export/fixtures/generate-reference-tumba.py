"""Translate the V1 engineering recipe into the exporter scene. Uses no CAD files."""

import argparse
import json
from math import atan2, ceil, cos, degrees, hypot, pi, radians, sin, sqrt, tau
from pathlib import Path
import sys


MODULE = 'reference-tumba'
UP = [0, 1, 0]
HORIZONTAL = [[1, 0, 0], [0, 0, -1], UP]
PALETTE = {
    'oak': ('#92704A', 'front'),
    'plywood': ('#1E1D1C', 'board'),
    'concrete': ('#B3B2AC', 'component'),
    'steel': ('#1B1B1C', 'metal'),
    'plastic': ('#35393D', 'component'),
    'leather': ('#1D1B19', 'finish'),
}


def add(a, b):
    return [x + y for x, y in zip(a, b, strict=True)]


def scale(v, factor):
    return [x * factor for x in v]


def cross(a, b):
    return [a[(i+1) % 3] * b[(i+2) % 3] - a[(i+2) % 3] * b[(i+1) % 3] for i in range(3)]


def normalise(v):
    return scale(v, 1 / hypot(*v))


def axes_for(normal, up=UP):
    normal = normalise(normal)
    tangent = normalise(cross(up, normal))
    return [tangent, cross(normal, tangent), normal]


def quaternion(axes):
    """Map the orthonormal frame columns to an XYZW rotation quaternion."""
    m = list(zip(*axes, strict=True))
    candidates = [1 + sum(m[i][i] for i in range(3))]
    candidates += [1 + m[i][i] - m[(i+1) % 3][(i+1) % 3] - m[(i+2) % 3][(i+2) % 3] for i in range(3)]
    biggest = max(range(4), key=candidates.__getitem__)
    d = 2 * sqrt(candidates[biggest])
    if biggest == 0:
        q = [(m[2][1]-m[1][2])/d, (m[0][2]-m[2][0])/d, (m[1][0]-m[0][1])/d, d/4]
    else:
        i = biggest - 1
        j, k = (i+1) % 3, (i+2) % 3
        q = [0.0] * 4
        q[i], q[j], q[k], q[3] = d/4, (m[i][j]+m[j][i])/d, (m[i][k]+m[k][i])/d, (m[k][j]-m[j][k])/d
    return scale(q, -1) if q[3] < 0 else q


def line(start, end):
    return dict(type='line', start=start, end=end)


def arc(start, end, center, clockwise=False):
    return dict(type='arc', start=start, end=end, center=center, clockwise=clockwise)


def circle(center, radius):
    return dict(type='circle', center=center, radius=radius)


def contour_bounds(loops, directions):
    """Evaluate the extrema of each line/circle/arc along the requested directions."""
    def one(u, v):
        values = []
        norm = hypot(u, v)

        def project(point):
            return u * point[0] + v * point[1]

        for ring in loops:
            for seg in ring:
                kind = seg['type']
                if kind == 'circle':
                    c, r = project(seg['center']), norm * seg['radius']
                    values.extend([c-r, c+r])
                    continue
                values.extend([project(seg['start']), project(seg['end'])])
                if kind == 'arc' and norm > 1e-12:
                    c = seg['center']
                    start, end = [atan2(p[1]-c[1], p[0]-c[0]) for p in (seg['start'], seg['end'])]
                    sign = -1 if seg['clockwise'] else 1
                    radius = norm * hypot(seg['start'][0]-c[0], seg['start'][1]-c[1])
                    direction = atan2(v, u)
                    for theta, span in [(direction, radius), (direction+pi, -radius)]:
                        if ((theta-start)*sign) % tau <= ((end-start)*sign) % tau:
                            values.append(project(c) + span)
        return min(values), max(values)

    return list(zip(*(one(u, v) for u, v in directions), strict=True))


def extrusion_bounds(contours, origin, axes, height):
    lo, hi = contour_bounds(contours, zip(*axes[:2], strict=True))
    end = scale(axes[2], height)
    return add(origin, [lo[i]+min(0, end[i]) for i in range(3)]), add(origin, [hi[i]+max(0, end[i]) for i in range(3)])


def closed_path(radius, start, sweep):
    sections = ceil(sweep / 90)
    positions = [radians(start+sweep*i/sections) for i in range(sections+1)]
    # Native horizontal local y is opposite to world Z.
    points = [[radius*cos(a), -radius*sin(a)] for a in positions]
    return [arc(p, q, [0, 0], clockwise=True) for p, q in zip(points, points[1:])]


def shell_loops(outer, inner, start, sweep):
    exterior = closed_path(outer, start, sweep)
    interior = [arc(s['end'], s['start'], s['center']) for s in reversed(closed_path(inner, start, sweep))]
    if sweep == 360:
        return [exterior, interior]
    return [exterior + [line(exterior[-1]['end'], interior[0]['start'])]
            + interior + [line(interior[-1]['end'], exterior[0]['start'])]]


def segment_loop(radius, offset, reverse=False):
    half_width = sqrt(radius**2-offset**2)
    start, end = [half_width, -offset], [-half_width, -offset]
    if reverse:
        start, end = end, start
    return [arc(start, end, [0, 0], clockwise=reverse), line(end, start)]


def translate_contours(contours, shift):
    return [[{key: add(value, shift) if key in ('start', 'end', 'center') else value
              for key, value in seg.items()} for seg in ring] for ring in contours]


def hole(row, center, face):
    return dict(name=row['id'], center=center, diameter=row['diameter'], depth=row['depth'], face=face)


def group(id, parent=None, translation=None, role=None, source=None):
    row = dict(id=id, name=id, moduleId=MODULE)
    if parent:
        row['parentId'] = parent
    if translation is not None:
        row['translation'] = translation
    if role:
        row['properties'] = {'BAZIS_AUTO_ROLE': role}
        if role == 'hardware_proxy':
            row['properties']['BAZIS_AUTO_REPRESENTATION'] = 'parametric_proxy'
        if source:
            row['properties']['BAZIS_AUTO_SOURCE'] = source
    return row


def make_scene(spec, assembly, pose):
    groups = []
    panel_rows = []
    solid_rows = []
    parents = {}
    motions = {}
    for moving in assembly['moving_groups']:
        id = moving['id']
        delta = scale(moving['axis'], moving['displayed_travel_mm']) if pose == 'open' else [0]*3
        motions[id] = delta
        groups.append(group(id, translation=delta, role='drawer' if id == 'drawer_group' else 'hardware_proxy'))
        for member in moving['members']:
            parents[member] = id
    handle_parent = parents['handle.foot']
    groups.append(group('handle', handle_parent, role='hardware_proxy', source='Custom reference-based sculpted handle'))

    def item(id, material, bounds, parent, role):
        lo, hi = bounds
        row = dict(id=id, moduleId=MODULE, name=id, materialId=material, min=lo, max=hi, role=role)
        if parent is not None:
            row['groupId'] = parent
        return row

    def add_solid(id, material, geometry, origin, axes, bounds, parent, role):
        row = item(id, material, bounds, parent, role)
        row.update(geometry=geometry, frame=dict(origin=origin, rotation=quaternion(axes)))
        solid_rows.append(row)

    def extrusion(id, material, contours, origin, axes, height, parent, role):
        bounds = extrusion_bounds(contours, origin, axes, height)
        add_solid(id, material, dict(kind='extrusion', height=height, contours=contours), origin, axes, bounds, parent, role)

    def revolution(id, material, origin, axes, radius, top, height, parent, role):
        u, v, n = axes
        deltas = [hypot(u[i], v[i]) for i in range(3)]
        end = add(origin, scale(n, height))
        lo = [min(origin[i]-radius*deltas[i], end[i]-top*deltas[i]) for i in range(3)]
        hi = [max(origin[i]+radius*deltas[i], end[i]+top*deltas[i]) for i in range(3)]
        shape = dict(kind='revolution', height=height, bottomRadius=radius, topRadius=top)
        add_solid(id, material, shape, origin, axes, (lo, hi), parent, role)

    def shape_panel(id, material, contours, origin, axes, height, parent, role, holes=()):
        lo, hi = contour_bounds(contours, [(1, 0), (0, 1)])
        panel = item(id, material, extrusion_bounds(contours, origin, axes, height), parent, role)
        shifted = add(add(origin, scale(axes[0], lo[0])), scale(axes[1], lo[1]))
        panel.update(plane='xy', frame=dict(origin=shifted, rotation=quaternion(axes), width=hi[0]-lo[0], height=hi[1]-lo[1], thickness=height),
                     contours=translate_contours(contours, scale(lo, -1)),
                     holes=[dict(h, center=add(h['center'], scale(lo, -1))) for h in holes])
        panel_rows.append(panel)

    holes_by_target = {}
    original_target = {}
    for h in assembly['holes']:
        target = h['target']
        original_target[h['id']] = target
        if 'target_section' in h:
            target += f'.section{h["target_section"]}'
        holes_by_target.setdefault(target, []).append(h)

    parts = []
    for part in assembly['parts']:
        id = part['id']
        sub_shapes = part.get('collision_geometry')
        if sub_shapes:
            groups.append(group(id, parents.get(id), role='hardware_proxy', source='Custom nested U-profile dimensional proxy'))
            for i, geometry in enumerate(sub_shapes):
                name = f'{id}.section{i}'
                parents[name] = id
                parts.append(dict(part, id=name, geometry=geometry))
        elif not id.startswith('handle.'):
            parts.append(part)

    for part in parts:
        id, material, g, role = (part[k] for k in ('id', 'material', 'geometry', 'role'))
        parent = parents.get(id)
        bores = holes_by_target.get(id, [])
        kind = g['kind']
        if kind == 'box':
            lo, size = g['minimum'], g['size']
            hi = add(lo, size)
            axis = max(range(3), key=lambda i: abs(bores[0]['axis'][i])) if bores else min(range(3), key=size.__getitem__)
            u, v = [i for i in range(3) if i != axis]
            panel = item(id, material, (lo, hi), parent, role)
            panel.update(plane=['yz', 'xz', 'xy'][axis], holes=[
                hole(h, [h['center'][u]-lo[u], h['center'][v]-lo[v]], 'min' if h['axis'][axis] > 0 else 'max') for h in bores
            ])
            panel_rows.append(panel)
            continue
        x, z = g['center']
        y, height = g['y_base'], g['height']
        origin = [x, y, z]
        if kind == 'frustum':
            revolution(id, material, origin, HORIZONTAL, g['bottom_radius'], g['top_radius'], height, parent, role)
        elif kind == 'circular_segment':
            r, rear = g['radius'], g['rear_offset']
            contours = [segment_loop(r, rear)]
            wall = g.get('wall_thickness')
            if wall is not None:
                contours.append(segment_loop(r-wall, rear-wall, reverse=True))
                extrusion(id, material, contours, origin, HORIZONTAL, height, parent, role)
            else:
                shape_panel(id, material, contours, origin, HORIZONTAL, height, parent, role)
        elif kind == 'radial':
            outer, inner, start, sweep = (g[key] for key in ('outer_radius', 'inner_radius', 'start_degrees', 'arc_degrees'))
            if inner == 0 and sweep == 360:
                shape_panel(id, material, [[circle([0, 0], outer)]], origin, HORIZONTAL, height, parent, role)
            elif id in ('fixed_wall', 'fascia', 'fascia_bracket'):
                contour = shell_loops(outer, inner, start, sweep)
                bounds = extrusion_bounds(contour, origin, HORIZONTAL, height)
                panel = item(id, material, bounds, parent, role)
                panel.update(plane='xy', bend=dict(center=[x, z], outerRadius=outer, thickness=outer-inner, startDegrees=start, arcDegrees=sweep))
                panel['holes'] = []
                for h in bores:
                    hx, hy, hz = h['center']
                    angle = degrees(atan2(hz-z, hx-x)) % 360
                    center = [radians((angle-start) % 360)*outer, hy-y]
                    panel['holes'].append(hole(h, center, 'min' if hypot(hx-x, hz-z) > outer-.05 else 'max'))
                panel_rows.append(panel)
            else:
                extrusion(id, material, shell_loops(outer, inner, start, sweep), origin, HORIZONTAL, height, parent, role)
        else:
            raise ValueError(f'Unsupported source geometry {kind!r} for {id!r}')

    handle = spec['handle']
    theta = radians(handle['angle_degrees'])
    normal = [cos(theta), 0, sin(theta)]
    axes = axes_for(normal)
    tangent = axes[0]
    body_radius = spec['dimensions_mm']['body_diameter'] / 2
    base = handle['base_height']
    rise = handle['transition_height']
    depth = handle['base_depth']
    grip_depth = handle['grip_depth']
    gap = depth - grip_depth
    upper = handle['height'] - base - rise
    w = handle['width']
    r = w / 2
    bottom = handle['center_y'] - handle['height'] / 2
    back = add(scale(normal, body_radius), scale(UP, bottom))

    lower_profile = [[arc([-r, r], [r, r], [0, r]), line([r, r], [r, base]), line([r, base], [-r, base]), line([-r, base], [-r, r])]]
    center_holes = [hole(h, [0, h['center'][1]-bottom], 'min') for h in holes_by_target['handle.foot']]
    shape_panel('handle.foot', 'steel', lower_profile, back, axes, depth, 'handle', 'handle', center_holes)

    radius = (rise**2+gap**2) / (4*gap)
    s_profile = [[line([0, 0], [0, depth]), line([0, depth], [rise, depth]), line([rise, depth], [rise, gap]),
                  arc([rise, gap], [rise/2, gap/2], [rise, gap-radius]), arc([rise/2, gap/2], [0, 0], [0, radius], True)]]
    transition = add(add(back, scale(UP, base)), scale(tangent, -w/2))
    extrusion('handle.transition', 'steel', s_profile, transition, [UP, normal, tangent], w, 'handle', 'handle')

    grip_profile = [[line([-r, 0], [r, 0]), line([r, 0], [r, upper-r]),
                     arc([r, upper-r], [-r, upper-r], [0, upper-r]), line([-r, upper-r], [-r, 0])]]
    grip = add(add(back, scale(UP, base+rise)), scale(normal, gap))
    extrusion('handle.grip', 'steel', grip_profile, grip, axes, grip_depth, 'handle', 'handle')

    for fastener in assembly['fasteners']:
        id = fastener['id']
        target = original_target[fastener['hole']]
        parent = 'drawer_group' if target.startswith('handle.') else parents.get(target)
        groups.append(group(id, parent, role='hardware_proxy', source=fastener['source']))
        p, axis = fastener['position'], normalise(fastener['axis'])
        axes = axes_for(axis, up=[1, 0, 0] if abs(axis[1]) > 0.99 else UP)
        radius, head_radius = fastener['diameter']/2, fastener['head_diameter']/2
        hh = fastener['head_height']
        revolution(id+'.shaft', 'steel', p, axes, radius, radius, fastener['length'], id, 'hardware_proxy')
        revolution(id+'.head', 'steel', add(p, scale(axis, -hh)), axes, head_radius, radius, hh, id, 'hardware_proxy')

    # World coordinates include the absolute pose; groups retain the relative movement.
    group_by_id = {row['id']: row for row in groups}
    for row in panel_rows + solid_rows:
        parent = row.get('groupId')
        while parent:
            if parent in motions:
                delta = motions[parent]
                row['min'] = add(row['min'], delta)
                row['max'] = add(row['max'], delta)
                if 'frame' in row:
                    row['frame']['origin'] = add(row['frame']['origin'], delta)
                if 'bend' in row:
                    row['bend']['center'] = add(row['bend']['center'], [delta[0], delta[2]])
            parent = group_by_id[parent].get('parentId')

    materials = [dict(id=id, name='BAZIS_AUTO_DRAWER_'+id.upper(), color=color, kind=kind)
                 for id, (color, kind) in PALETTE.items()]
    for material in materials:
        if material['kind'] in ('board', 'front', 'metal', 'finish'):
            material['unit'] = 'м²'
    title = 'Контрольная тумба PERO Ø430 × 440'
    objects = panel_rows + solid_rows
    bounds = {side: [merge(row[side][i] for row in objects) for i in range(3)] for side, merge in [('min', min), ('max', max)]}
    return dict(units='mm', name=title, modules=[dict(id=MODULE, name=title)], materials=materials,
                bounds=bounds, groups=groups, panels=panel_rows, solids=solid_rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--v1', type=Path, required=True, help='Local bazis_auto checkout containing the V1 engineering recipe')
    parser.add_argument('--pose', choices=('closed', 'open'), default='closed')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(args.v1.resolve()))
    from examples.reference_tumba.assembly_builder import build_assembly

    spec = json.loads((args.v1 / 'examples/reference_tumba/spec.json').read_text(encoding='utf-8'))
    assembly = build_assembly(spec)
    scene = make_scene(spec, assembly, args.pose)
    args.output.write_text(json.dumps(scene, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
