"""Положение в мировой системе координат и изменение размеров плоской панели."""
from dataclasses import replace
from math import hypot

import cadquery as cq
from OCP.gp import gp_Quaternion, gp_Trsf, gp_Vec

from .profile import EPS, Arc, Circle, Line, Pocket, number, point, require


def bounds(body):
    b = body.BoundingBox()
    return [b.xmin, b.ymin, b.zmin], [b.xmax, b.ymax, b.zmax]


def place(body, origin, rotation):
    """Поворот единичным кватернионом [x,y,z,w] вокруг локального нуля и перенос."""
    xyz = point(origin, 3)
    q = point(rotation, 4)
    length = hypot(*q)
    require(abs(length-1) <= EPS, "Для поворота нужен единичный кватернион")
    q = [x/length for x in q]
    transform = gp_Trsf()
    transform.SetRotation(gp_Quaternion(*q))
    transform.SetTranslationPart(gp_Vec(*xyz))
    return body.moved(cq.Location(transform)), dict(origin=xyz, rotation=q)


def resize(width, height, scale, mirror, outline, openings, pockets):
    """Масштабируем габариты, дуги и центры операций. Размер инструмента остаётся в мм."""
    require(type(scale) in (float, int) and 0 < scale < float("inf"),
            "Масштаб должен быть положительным конечным числом")
    require(type(mirror) is bool, "Отражение должно быть логическим значением")
    width, height = number(width, positive=True), number(height, positive=True)

    def xy(p):
        u, v = point(p)
        return (width-u if mirror else u)*scale, v*scale

    ring = []
    for segment in outline:
        require(isinstance(segment, (Line, Arc)), "Ожидается отрезок или дуга")
        start, end = xy(segment.start), xy(segment.end)
        if isinstance(segment, Arc):
            require(type(segment.clockwise) is bool, "Укажите направление дуги")
            ring.append(Arc(start, end, xy(segment.center), segment.clockwise != mirror))
        else:
            ring.append(Line(start, end))

    def centers(operations, expected):
        for op in operations:
            require(isinstance(op, expected), "Неверная операция на пласти панели")
            yield replace(op, center=xy(op.center))

    return (number(width*scale, positive=True), number(height*scale, positive=True), ring,
            list(centers(openings, Circle)), list(centers(pockets, Pocket)))
