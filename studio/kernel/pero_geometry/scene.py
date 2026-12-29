"""Мировые координаты в миллиметрах, вертикаль Y."""
from copy import deepcopy
from dataclasses import dataclass
from math import cos, isclose, radians, sin
from re import fullmatch

import cadquery as cq

from .profile import (
    EPS, Arc, Line, bands, machined_panel, make_outline, number, point, rectangle, require, text,
)


@dataclass(frozen=True)
class Model:
    _scene: dict
    bodies: dict[str, cq.Shape]

    @property
    def scene(self) -> dict:
        """Данные для B3D. Ограничения передачи не мешают измерять тела."""
        # У кромки B3D в Mat и Sign остаётся только имя, без ID материала и RGB.
        materials = {m["id"]: m for m in self._scene["materials"]}
        used = {}
        for panel in self._scene["panels"]:
            for edge in panel["edges"]:
                material = materials[edge["materialId"]]
                name = material["name"]
                first = used.setdefault(name, material)
                if first["color"].upper() != material["color"].upper():
                    raise ValueError(
                        f'Кромка «{name}» имеет разные цвета у материалов '
                        f'«{first["id"]}» ({first["color"]}) и «{material["id"]}» ({material["color"]}). '
                        'Для экспорта B3D задайте кромкам разные названия.'
                    )
        return self._scene


def bounds(body):
    b = body.BoundingBox()
    return [b.xmin, b.ymin, b.zmin], [b.xmax, b.ymax, b.zmax]


class Scene:
    """Сборка из панелей с постоянными идентификаторами, заданными программой."""

    def __init__(self, name: str, module_id: str = "main"):
        self._name = text(name)
        self._module_id = text(module_id)
        self._materials = {}
        self._panels = []
        self._bodies = {}

    def material(self, id: str, name: str, color: str):
        require(text(id) not in self._materials, "Повторный идентификатор материала")
        require(isinstance(color, str) and fullmatch(r"#[0-9A-Fa-f]{6}", color),
                "Цвет материала должен иметь формат #RRGGBB")
        self._materials[id] = dict(id=id, name=text(name), color=color)

    def _part(self, id, name, material, plane):
        require(text(id) not in self._bodies, "Повторный идентификатор детали")
        require(text(material) in self._materials, "Неизвестный материал панели")
        require(plane in ("xy", "xz", "yz"), "Плоскость должна быть xy, xz или yz")
        return dict(id=id, name=text(name), moduleId=self._module_id, materialId=material,
                    plane=plane, edges=[], holes=[])

    def _add(self, panel, body):
        solids = body.Solids()
        require(body.isValid() and len(solids) == 1 and solids[0].Volume() > 0,
                "Панель должна образовать одно корректное тело")
        for low, high in zip(panel["min"], panel["max"]):
            require(number(high)-number(low) > EPS, "Размер панели вне диапазона")
        self._panels.append(panel)
        self._bodies[panel["id"]] = solids[0]

    def panel(self, id: str, name: str, material: str, *, plane: str, origin,
              width: float, height: float, thickness: float,
              outline=None, openings=(), pockets=(), edges=()):
        """Начало в мировом минимуме. Первая буква плоскости задаёт U, вторая V."""
        data = self._part(id, name, material, plane)
        lo = point(origin, 3)
        dimensions = dict(zip(plane, (width, height)))
        hi = [low + number(dimensions.get(axis, thickness), positive=True)
              for axis, low in zip("xyz", lo)]
        ring = rectangle(width, height) if outline is None else list(outline)
        body, contours, holes = machined_panel(plane, lo, thickness, ring,
                                               list(openings), list(pockets))
        measured_lo, measured_hi = bounds(body)
        require(all(abs(a-b) <= EPS for a, b in zip(lo+hi, measured_lo+measured_hi)),
                "Границы контура не совпадают с положением и размерами панели")
        data.update(min=lo, max=hi, contours=contours, holes=holes,
                    edges=bands(edges, contours, self._materials))
        self._add(data, body)

    def bend(self, id: str, name: str, material: str, *, center, bottom: float, height: float,
             outer_radius: float, thickness: float, start_degrees: float, arc_degrees: float):
        """Сектор вертикального цилиндра. Центр в XZ, угол от +X к +Z."""
        data = self._part(id, name, material, "xy")
        x, z = point(center)
        inner = number(outer_radius, positive=True) - number(thickness, positive=True)
        require(inner > EPS, "Толщина должна быть меньше внешнего радиуса")
        require(number(arc_degrees, positive=True) < 360, "Угол гиба должен быть меньше 360°")
        start = radians(number(start_degrees) % 360)
        sweep = radians(arc_degrees)
        number(bottom)
        number(height, positive=True)

        def at(radius, angle):
            return radius*cos(angle), radius*sin(angle)

        a, b = at(outer_radius, start), at(outer_radius, start+sweep)
        c, d = at(inner, start+sweep), at(inner, start)
        frame = cq.Plane.named("XZ", origin=(x, bottom, z))
        _, wire, _ = make_outline(frame, [
            Arc(a, b, (0, 0)), Line(b, c), Arc(c, d, (0, 0), clockwise=True), Line(d, a),
        ])
        body = cq.Solid.extrudeLinear(wire, [], (0, height, 0))
        expected = sweep/2 * (outer_radius**2 - inner**2) * height
        require(isclose(body.Volume(), expected, rel_tol=1e-9, abs_tol=1e-5),
                "Объём гиба не совпал с заданными радиусами и углом")
        lo, hi = bounds(body)
        data.update(min=lo, max=hi,
                    bend=dict(center=[x, z], outerRadius=outer_radius, thickness=thickness,
                              startDegrees=start_degrees, arcDegrees=arc_degrees))
        self._add(data, body)

    def build(self) -> Model:
        require(self._panels, "Пустая сцена")
        data = dict(units="mm", name=self._name, modules=[dict(id=self._module_id, name=self._name)],
                    materials=list(self._materials.values()), panels=self._panels)
        # Shape.move() меняет объект на месте. Следующая редакция должна получить исходные тела.
        return Model(deepcopy(data), {key: body.copy() for key, body in self._bodies.items()})