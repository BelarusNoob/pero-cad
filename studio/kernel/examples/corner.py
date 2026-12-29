"""Пример программы изделия. Изменяем радиус полки, сохраняя привязки и постоянные ID."""
from math import sqrt

from pero_geometry import Arc, Band, Circle, Line, Pocket, Scene


def build(radius: float):
    x, y, z = 130, 65, -80
    thickness, clearance, height = 18, 2, 360
    inner = radius + clearance
    offset = (radius - 40) / sqrt(2)
    s = Scene("Радиусный узел", module_id="corner")
    s.material("board", "Образец плиты", "#BA9274")
    s.material("edge", "Образец кромки", "#946342")
    s.panel("shelf", "Полка", "board", plane="xz", origin=(x, y+120, z),
            width=radius, height=radius, thickness=thickness,
            outline=[Line((0, 0), (radius, 0)),
                     Arc((radius, 0), (0, radius), (0, 0)),
                     Line((0, radius), (0, 0))],
            openings=[Circle((85, 90), 16)],
            pockets=[Pocket((offset, offset), 8, 10, face="max", name="Карман")],
            edges=[Band(1, "edge", 0.5, 22)])
    s.bend("bend", "Гиб", "board", center=(x, z), bottom=y, height=height,
           outer_radius=inner+thickness, thickness=thickness, start_degrees=0, arc_degrees=90)
    s.panel("return", "Продолжение", "board", plane="yz", origin=(x+inner, y, z-140),
            width=height, height=140, thickness=thickness)
    return s.build()


if __name__ == "__main__":
    import argparse
    import json
    from sys import stdout

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("radius", type=float)
    model = build(parser.parse_args().radius)
    stdout.buffer.write(json.dumps(model.scene, ensure_ascii=False, allow_nan=False).encode("utf-8"))
