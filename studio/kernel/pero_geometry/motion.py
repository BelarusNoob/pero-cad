"""Поступательный ход одной жёсткой группы без вращения."""
from copy import deepcopy
from dataclasses import dataclass
from math import hypot

from .placement import bounds
from .profile import EPS, number, point, require, text


@dataclass(frozen=True)
class Slide:
    moving_ids: tuple[str, ...]
    offset: tuple[float, float, float]

    def __post_init__(self):
        require(isinstance(self.moving_ids, tuple) and self.moving_ids,
                "Укажите детали подвижной группы")
        require(len({text(k) for k in self.moving_ids}) == len(self.moving_ids),
                "Повторная деталь в подвижной группе")
        object.__setattr__(self, "offset", tuple(point(self.offset, 3)))
        require(hypot(*self.offset) > EPS, "Нулевой ход группы")

    def _check(self, bodies):
        require(all(k in bodies for k in self.moving_ids), "Не найдены все детали подвижной группы")

    def attach(self, source: dict, group_id: str, name: str, *, origin) -> dict:
        """Новая сцена с линейным ходом выбранных деталей одного модуля."""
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
                    "Для линейного хода укажите свободные детали одного модуля")
            part["groupId"] = group_id
        scene["explicitGroupFrames"] = True
        groups.append(dict(id=group_id, moduleId=module, name=text(name),
                           linearMotion=dict(origin=point(origin, 3), delta=list(self.offset))))
        return scene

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
