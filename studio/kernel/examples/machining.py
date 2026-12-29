"""Испытание двух независимых образцов. Размеры в миллиметрах."""
from math import pi

from pero_geometry import Arc, Band, Circle, Line, Pocket, Scene


def build(scale: float):
    s = Scene("Контроль привязок", module_id="geometry")
    s.material("board", "Панель", "#BEA480")
    s.material("band", "Кромка", "#AC8263")
    s.oriented("face", "Зеркальный сектор", "board", origin=(400, 5, 7),
               rotation=(0.5, 0.5, 0.5, 0.5), width=100, height=100, thickness=16,
               scale=scale, mirror=True, outline=[
                   Line((0, 0), (100, 0)), Arc((100, 0), (0, 100), (0, 0)),
                   Line((0, 100), (0, 0))],
               openings=[Circle((20, 25), 6)],
               pockets=[Pocket((40, 35), 8, 10, "max", "Фрезеровка")],
               edges=[Band(1, "band", 1, 23), Band(0, "band", 0.5, 21, contour=1)])
    s.bend("round", "Дуга", "board", center=(10, 20), bottom=30, height=180,
           outer_radius=100, thickness=16, start_degrees=-45, arc_degrees=120,
           pockets=[Pocket((25*pi, 40), 12, 6, "min", "Снаружи"),
                    Pocket((25*pi, 80), 12, 8, "max", "Изнутри"),
                    Pocket((50*pi, 140), 10, 16, "min", "Сквозная")])
    return s.build()


if __name__ == "__main__":
    import argparse
    import json
    from sys import stdout

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scale", type=float)
    model = build(parser.parse_args().scale)
    stdout.buffer.write(json.dumps(model.scene, ensure_ascii=False, allow_nan=False).encode("utf-8"))
