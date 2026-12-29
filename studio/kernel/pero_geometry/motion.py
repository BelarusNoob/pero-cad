"""Независимые перемещения и повороты жёстких групп."""
from copy import deepcopy
from dataclasses import dataclass
from math import hypot

from .placement import bounds
from .profile import EPS, number, point, require, text


class MovingGroup:
    moving_ids: tuple[str, ...]

    def _validate_ids(self):
        require(isinstance(self.moving_ids, tuple) and self.moving_ids,
                "Укажите детали подвижной группы")
        require(len({text(k) for k in self.moving_ids}) == len(self.moving_ids),
                "Повторная деталь в подвижной группе")

    def _check(self, bodies):
        require(all(k in bodies for k in self.moving_ids), "Не найдены все детали подвижной группы")

    def _attach(self, source, group_id, name, **movement):
        text(group_id)
        scene = deepcopy(source)
        groups = scene.setdefault("groups", [])
        require(all(g["id"] != group_id for g in groups), "Повторный идентификатор группы")
        parts = scene["panels"] + scene.get("solids", [])
        by_id = {p["id"]: p for p in parts}
        require(len(parts) == len(by_id), "Повторный идентификатор детали")
        self._check(by_id)
        module = by_id[self.moving_ids[0]]["moduleId"]
        for key in self.moving_ids:
            part = by_id[key]
            require("groupId" not in part and part["moduleId"] == module,
                    "Для движения укажите свободные детали одного модуля")
            part["groupId"] = group_id
        scene["explicitGroupFrames"] = True
        groups.append(dict(id=group_id, moduleId=module, name=text(name), **movement))
        return scene


@dataclass(frozen=True)
class Hinge(MovingGroup):
    """Поворот вокруг мировой оси. Угол в градусах, знак по правилу правой руки."""

    moving_ids: tuple[str, ...]
    origin: tuple[float, float, float]
    axis: tuple[float, float, float]
    angle_degrees: float

    def __post_init__(self):
        self._validate_ids()
        object.__setattr__(self, "origin", tuple(point(self.origin, 3)))
        object.__setattr__(self, "axis", tuple(point(self.axis, 3)))
        require(0.1 <= abs(number(self.angle_degrees)) <= 360, "Проверьте угол поворота")
        require(hypot(*self.axis) >= 1e-8, "Нулевая ось поворота")
        self._end()

    def _end(self):
        return tuple(number(a + b) for a, b in zip(self.origin, self.axis))

    def attach(self, source: dict, group_id: str, name: str) -> dict:
        return self._attach(source, group_id, name, rotationMotion=dict(
            origin=list(self.origin), axis=list(self.axis), angleDegrees=self.angle_degrees))

    def pose(self, bodies, fraction: float):
        self._check(bodies)
        require(0 <= number(fraction) <= 1, "Положение вне заданного хода")
        return {k: body.rotate(self.origin, self._end(), self.angle_degrees * fraction)
                if k in self.moving_ids else body.copy() for k, body in bodies.items()}


@dataclass(frozen=True)
class Slide(MovingGroup):
    moving_ids: tuple[str, ...]
    offset: tuple[float, float, float]

    def __post_init__(self):
        self._validate_ids()
        object.__setattr__(self, "offset", tuple(point(self.offset, 3)))
        require(hypot(*self.offset) > EPS, "Нулевой ход группы")

    def attach(self, source: dict, group_id: str, name: str, *, origin) -> dict:
        """Новая сцена с линейным ходом выбранных деталей одного модуля."""
        return self._attach(source, group_id, name,
                            linearMotion=dict(origin=point(origin, 3), delta=list(self.offset)))

    def pose(self, bodies, fraction: float):
        """Отдельная копия тел при доле хода от 0 до 1."""
        self._check(bodies)
        require(0 <= number(fraction) <= 1, "Положение вне заданного хода")
        delta = tuple(t*fraction for t in self.offset)
        return {k: body.translate(delta) if k in self.moving_ids else body.copy()
                for k, body in bodies.items()}

    def clearance_bounds(self, bodies) -> dict[tuple[str, str], float]:
        """Нижние границы расстояний до неподвижных тел за весь ход, в мм.

        По каждой оси координата любой точки линейна по доле хода. Крайние
        положения ограничивают весь путь габаритным параллелепипедом.
        Нуль требует точной проверки, сам по себе он не доказывает пересечение.
        """
        self._check(bodies)
        fixed = {k: bounds(b) for k, b in bodies.items() if k not in self.moving_ids}
        result = {}
        for moving in self.moving_ids:
            lo, hi = bounds(bodies[moving])
            swept = [(a+min(0, d), b+max(0, d)) for a, b, d in zip(lo, hi, self.offset)]
            for key, (low, high) in fixed.items():
                gaps = [max(0, a-y, x-b) for (a, b), x, y in zip(swept, low, high)]
                result[moving, key] = hypot(*gaps)
        return result
