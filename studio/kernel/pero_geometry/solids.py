"""Тела вращения из замкнутого меридионального сечения."""
from dataclasses import KW_ONLY, dataclass
from math import isclose, pi

import cadquery as cq

from .placement import bounds, place
from .profile import EPS, Arc, Line, make_outline, require


@dataclass(frozen=True)
class Turned:
    """Профиль из линий и дуг в координатах (радиус, высота). Ось вращения +Z."""

    id: str
    name: str
    material: str
    _: KW_ONLY
    profile: list[Line | Arc] | tuple[Line | Arc, ...]
    origin: tuple[float, float, float] = (0, 0, 0)
    rotation: tuple[float, float, float, float] = (0, 0, 0, 1)


def build_solid(form: Turned):
    require(isinstance(form, Turned), "Неизвестная форма объёмной детали")
    profile, wire, face = make_outline(cq.Plane.named("XZ"), form.profile)
    require(face.BoundingBox().xmin >= -EPS, "Профиль пересекает ось вращения")
    local = cq.Solid.revolve(wire, [], 360, (0, 0, 0), (0, 0, 1))
    # Теорема Гульдина для площади сечения и траектории его центра масс.
    expected = 2*pi*face.Center().x*face.Area()
    require(isclose(local.Volume(), expected, rel_tol=1e-9, abs_tol=1e-5),
            "Объём точёного тела не совпал с объёмом по профилю")
    body, frame = place(local, form.origin, form.rotation)
    lo, hi = bounds(body)
    data = dict(id=form.id, name=form.name, materialId=form.material, min=lo, max=hi,
                frame=frame, geometry=dict(kind="turned", profile=profile))
    return data, body
