"""Эскиз выдвижного узла. Совместимость с направляющими и крепёж не проверены."""
from pero_geometry import Arc, Circle, Line, Model, Scene, Slide, Turned
from pero_geometry.profile import number, require


SLIDE = Slide(("side-left", "side-right", "front", "back", "bottom", "face", "knob"),
              (0, 0, -350))


def build(width: float, *, clearance: float = 12.5) -> Model:
    """Ширина по опорам, боковой зазор между опорой и коробом. Вперёд по −Z."""
    support, wall, depth = 18, 16, 400
    inset = support + number(clearance, positive=True)
    box = number(width, positive=True) - 2*inset
    inside = number(box - 2*wall, positive=True)
    bottom, floor, height = 30, 8, 120
    face_gap, face_thickness = 2, 18
    front_z = -face_gap
    face_z = front_z - face_thickness
    axis_x, axis_y = width/2, 100

    s = Scene("Эскиз выдвижного узла", module_id="drawer")
    s.material("board", "Плита", "#BF9E82")
    s.material("plywood", "Фанера", "#E1C5A3")
    s.material("paint", "Окрашенная плита", "#4B736C")
    s.material("oak", "Дуб", "#97643F")

    for side, label, support_x, side_x in (
        ("left", "Левая", 0, inset),
        ("right", "Правая", width-support, width-inset-wall),
    ):
        s.panel("support-"+side, label+" опора", "board", plane="yz",
                origin=(support_x, 0, 0), width=200, height=450, thickness=support)
        s.panel("side-"+side, label+" стенка", "plywood", plane="yz",
                origin=(side_x, bottom+floor, front_z), width=height, height=depth, thickness=wall)

    x, y = inset+wall, bottom+floor
    s.panel("back", "Задняя стенка", "plywood", plane="xy",
            origin=(x, y, front_z+depth-wall), width=inside, height=height, thickness=wall)
    s.panel("front", "Передняя стенка", "plywood", plane="xy",
            origin=(x, y, front_z), width=inside, height=height, thickness=wall,
            openings=[Circle((axis_x-x, axis_y-y), 2.5)])
    s.panel("bottom", "Накладное дно", "plywood", plane="xz",
            origin=(inset, bottom, front_z), width=box, height=depth, thickness=floor)
    s.panel("face", "Фасад", "paint", plane="xy",
            origin=(2, 2, face_z), width=width-4, height=196, thickness=face_thickness,
            openings=[Circle((axis_x-2, axis_y-2), 2.5)])

    # Сечение в координатах (радиус, высота). Отверстие Ø4 глухое, глубина 12 мм.
    s.solid(Turned("knob", "Точёная ручка", "oak",
                   origin=(axis_x, axis_y, face_z), rotation=(0, 1, 0, 0),
                   profile=[
                       Line((0, 12), (2, 12)), Line((2, 12), (2, 0)),
                       Line((2, 0), (7, 0)), Line((7, 0), (7, 16)),
                       Arc((7, 16), (11, 20), (11, 16), clockwise=True),
                       Line((11, 20), (14, 20)), Arc((14, 20), (14, 30), (14, 25)),
                       Line((14, 30), (0, 30)), Line((0, 30), (0, 12)),
                   ]))
    return s.build()


def scene_for_export(model: Model) -> dict:
    """Группа без смещения. Начало хода в центре лицевой стороны фасада."""
    scene = model.scene
    parts = scene["panels"] + scene.get("solids", [])
    by_id = {p["id"]: p for p in parts}
    require(len(parts) == len(by_id) and by_id.keys() == model.bodies.keys(),
            "Состав документа не совпадает с телами модели")
    require(by_id.keys() == set(SLIDE.moving_ids) | {"support-left", "support-right"},
            "Изменился состав выдвижного узла")
    require(not scene.get("groups") and all(p["moduleId"] == "drawer" and "groupId" not in p
                                            for p in parts),
            "Ожидаются детали модуля drawer без предварительной группировки")
    face = by_id["face"]
    x, y, z = face["min"]
    origin = [(x+face["max"][0])/2, (y+face["max"][1])/2, z]
    return SLIDE.attach(scene, "slide", "Выдвижной ящик", origin=origin)


if __name__ == "__main__":
    import argparse
    import json
    from sys import stdout

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("width", type=float)
    document = scene_for_export(build(parser.parse_args().width))
    stdout.buffer.write(json.dumps(document, ensure_ascii=False, allow_nan=False).encode("utf-8"))
