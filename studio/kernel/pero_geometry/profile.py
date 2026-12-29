"""Контуры плоской панели и операции в локальных координатах U,V, включая развёртки."""
from dataclasses import dataclass
from math import atan2, cos, degrees, dist, isclose, pi, sin

import cadquery as cq
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
from OCP.BRepLib import BRepLib
from OCP.Geom import Geom_CylindricalSurface
from OCP.Geom2d import Geom2d_Ellipse
from OCP.gp import gp_Ax2d, gp_Ax3, gp_Dir, gp_Dir2d, gp_Pnt, gp_Pnt2d


EPS = 1e-6
Point = tuple[float, float]


@dataclass(frozen=True)
class Line:
    start: Point
    end: Point


@dataclass(frozen=True)
class Arc:
    start: Point
    end: Point
    center: Point
    clockwise: bool = False


@dataclass(frozen=True)
class Circle:
    center: Point
    radius: float


@dataclass(frozen=True)
class Pocket:
    """Круговая фрезерная выборка. Глубина на всю толщину даёт сквозную обработку."""

    center: Point
    diameter: float
    depth: float
    face: str = "max"
    name: str | None = None


@dataclass(frozen=True)
class Band:
    """Привязка кромки B3D к исходному сегменту. Объём кромки в тело панели не входит.

    Нулевой контур внешний, затем идут круглые вырезы в порядке задания.
    """

    segment: int
    material: str
    thickness: float
    width: float | None = None
    contour: int = 0


def require(condition, message):
    if not condition:
        raise ValueError(message)


def text(value):
    require(isinstance(value, str) and value.strip() and value.isprintable(),
            "Укажите непустое имя или идентификатор без управляющих символов")
    return value


def number(value, *, positive=False):
    require(type(value) in (float, int) and abs(value) <= 1_000_000, "Число вне диапазона B3D")
    require(not positive or value > EPS, "Размер должен быть положительным")
    return value


def point(coords, size=2):
    require(isinstance(coords, (list, tuple)) and len(coords) == size,
            f"У точки должно быть {size} координат")
    return [number(x) for x in coords]


def rectangle(width, height):
    corners = [(0, 0), (width, 0), (width, height), (0, height)]
    return [Line(p, corners[(i+1) % 4]) for i, p in enumerate(corners)]


def arc_edge(frame, start, end, center, clockwise):
    # При малой стреле построение по трём точкам заметно сдвигает центр дуги.
    x, y = center
    radius = dist(start, center)
    require(radius > EPS and abs(radius-dist(end, center)) <= EPS,
            "Начало и конец дуги должны лежать на одной окружности")
    a = degrees(atan2(start[1]-y, start[0]-x))
    b = degrees(atan2(end[1]-y, end[0]-x))
    if clockwise:
        a, b = b, a
    arc = cq.Edge.makeCircle(radius, (x, y, 0), angle1=a, angle2=b, orientation=not clockwise)
    return arc.transformShape(frame.rG)


def make_outline(frame, segments):
    """Проверяем исходный порядок до сборки проволоки, которую OCCT может переупорядочить."""
    wire_edges, ring = [], []
    require(segments and all(isinstance(s, (Line, Arc)) for s in segments),
            "Нужен замкнутый обход из отрезков и дуг")
    for i, s in enumerate(segments):
        start, end = point(s.start), point(s.end)
        require(dist(start, end) > EPS, "Нулевая длина сегмента")
        require(start == point(segments[i-1].end), "Разрыв контура панели")
        if isinstance(s, Arc):
            require(type(s.clockwise) is bool, "Укажите направление дуги")
            center = point(s.center)
            edge = arc_edge(frame, start, end, center, s.clockwise)
            ring.append(dict(type="arc", start=start, end=end, center=center, clockwise=s.clockwise))
        else:
            edge = cq.Edge.makeLine(frame.toWorldCoords(start), frame.toWorldCoords(end))
            ring.append(dict(type="line", start=start, end=end))
        wire_edges.append(edge)
    wire = cq.Wire.assembleEdges(wire_edges)
    require(wire.IsClosed() and wire.isValid(), "Не удалось замкнуть контур")
    face = cq.Face.makeFromWires(wire)
    require(face.isValid() and face.Area() > EPS, "Вырожденный контур или самопересечение")
    return ring, wire, face


def bands(edges, contours, materials):
    seen, result = set(), []
    for edge in edges:
        require(isinstance(edge, Band), "Укажите кромку Band")
        i, j = edge.contour, edge.segment
        require(type(i) is int and type(j) is int and 0 <= i < len(contours)
                and 0 <= j < len(contours[i]), "Кромка вне контура")
        require((i, j) not in seen, "Повторная кромка на сегменте")
        require(text(edge.material) in materials, "Неизвестный материал кромки")
        seen.add((i, j))
        record = dict(contourIndex=i, segmentIndex=j, materialId=edge.material,
                      thickness=number(edge.thickness, positive=True))
        if edge.width is not None:
            record["width"] = number(edge.width, positive=True)
        result.append(record)
    return result


def pocket_records(pockets, thickness):
    """Проверки круговых выборок общие для плоской панели и развёртки гиба."""
    holes, names = [], set()
    for op in pockets:
        require(len(holes) < 1024, "Лимит B3D на панель составляет 1024 выборки")
        require(isinstance(op, Pocket), "Для выборки укажите Pocket")
        center = point(op.center)
        diameter = number(op.diameter, positive=True)
        depth = number(op.depth, positive=True)
        require(depth == thickness or depth < thickness-EPS, "Недопустимая глубина выборки")
        require(op.face in ("min", "max"), "Сторона выборки должна быть min или max")
        name = text(op.name) if op.name is not None else f"Выборка {len(holes)+1}"
        require(name not in names, "Повторное имя выборки")
        names.add(name)
        for previous in holes:
            require(dist(center, previous["center"]) > (diameter+previous["diameter"])/2 + 0.01,
                    "Круговые выборки должны быть разнесены")
        holes.append(dict(center=center, diameter=diameter, depth=depth, face=op.face, name=name))
    return holes


def machined_panel(plane, origin, thickness, outline, openings, pockets):
    frame = cq.Plane.named(plane.upper(), origin=origin)
    # В XZ ось V идёт по +Z, а положительное направление толщины по +Y.
    normal = frame.zDir * (-1 if plane == "xz" else 1)
    ring, wire, face = make_outline(frame, outline)
    solid = cq.Solid.extrudeLinear(wire, [], normal * thickness)
    expected = face.Area() * thickness
    contours, cuts = [ring], []
    for op in openings:
        require(isinstance(op, Circle), "Для сквозного выреза укажите Circle")
        center, radius = point(op.center), number(op.radius, positive=True)
        # При радиусе до 0,05 мм проверка контура Rust сводит окружность в одну точку.
        require(radius > 0.05, "Вырез меньше разрешения контура B3D")
        contours.append([dict(type="circle", center=center, radius=radius)])
        cuts.append((center, radius, thickness, 0))

    holes = pocket_records(pockets, thickness)
    for h in holes:
        offset = 0 if h["face"] == "min" else thickness-h["depth"]
        cuts.append((h["center"], h["diameter"]/2, h["depth"], offset))
    for i, (center, radius, depth, offset) in enumerate(cuts):
        axis = frame.toWorldCoords(center)
        vertex = cq.Vertex.makeVertex(*axis.toTuple())
        require(face.distance(vertex) <= EPS and wire.distance(vertex) > radius+EPS,
                "Круг должен целиком лежать внутри контура")
        for other, r, _, _ in cuts[:min(i, len(openings))]:
            require(dist(center, other) > radius+r+EPS, "Вырезы и выборки должны быть разнесены")
        tool = cq.Solid.makeCylinder(radius, depth, axis + normal*offset, normal)
        solid = solid.cut(tool)
        expected -= pi*radius**2*depth
    require(isclose(solid.Volume(), expected, rel_tol=1e-9, abs_tol=1e-5),
            "Объём панели не совпал с контуром и обработками")
    return solid, contours, holes


def _radial_tool(center, angle, radius, outer, low, high):
    """Круг на развёртке. Координаты цилиндра OCCT задаются в радианах и миллиметрах."""
    # Ось направлена вниз, чтобы положительный угол шёл от +X к +Z.
    # Шов параметризации переносим на противоположную сторону от выборки.
    axis = gp_Ax3(gp_Pnt(*center), gp_Dir(0, -1, 0), gp_Dir(-cos(angle), 0, -sin(angle)))
    angular = radius/outer
    major = gp_Dir2d(0, 1) if radius >= angular else gp_Dir2d(1, 0)
    ellipse = Geom2d_Ellipse(gp_Ax2d(gp_Pnt2d(pi, 0), major),
                             max(radius, angular), min(radius, angular))

    def cap(r):
        cylinder = Geom_CylindricalSurface(axis, r)
        native = BRepBuilderAPI_MakeEdge(ellipse, cylinder).Edge()
        require(BRepLib.BuildCurves3d_s(native, 1e-8), "Не построена граница выборки на цилиндре")
        edge = cq.Edge(native)
        wire = cq.Wire.assembleEdges([edge])
        face = BRepBuilderAPI_MakeFace(cylinder, wire.wrapped, True).Face()
        return edge, cq.Face(face)

    a, inside = cap(low)
    b, outside = cap(high)
    wall = cq.Face.makeRuledSurface(a, b)
    tool = cq.Solid.makeSolid(cq.Shell.makeShell([inside, outside, wall]))
    require(tool.isValid(), "Не удалось построить радиальную выборку")
    return tool


def cut_bend(body, holes, *, origin, outer, inner, start, sweep, height):
    """U по наружной дуге на всех глубинах, V направлена вверх.

    При переносе параметрических кривых в пространство OCCT строит приближение.
    Для каждой операции сверяем объём с интегралом по радиусу. Допуск 1e-6
    от удалённого объёма или 1e-4 мм³, в зависимости от того, что больше.
    """
    x, y, z = origin
    for hole in holes:
        u, v = hole["center"]
        radius = hole["diameter"]/2
        require(min(u, v, outer*sweep-u, height-v) > radius+EPS,
                "Круг должен лежать внутри развёртки гиба")
        depth = hole["depth"]
        low, high = (outer-depth, outer) if hole["face"] == "min" else (inner, inner+depth)
        tool = _radial_tool((x, y+v, z), start+u/outer, radius, outer, low, high)
        cut = body.cut(tool, tol=EPS)
        # Площадь круга на заданном радиусе пропорциональна отношению радиусов.
        removed = pi*radius**2*depth*(low+high)/(2*outer)
        measured = body.Volume(1e-8) - cut.Volume(1e-8)
        require(measured > 0 and isclose(measured, removed, rel_tol=1e-6, abs_tol=1e-4),
                f'Не подтверждён объём выборки «{hole["name"]}» на гибе')
        body = cut
    return body
