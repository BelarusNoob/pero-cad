"""Консоль «Линия». Геометрический образец без направляющих и крепежа."""
from math import isfinite, pi, sqrt

from pero_geometry import Arc, Band, Circle, Line, Model, Pocket, Scene, Slide, Turned


SLIDE = Slide(("drawer-left", "drawer-right", "drawer-front", "drawer-back",
               "drawer-bottom", "face", "knob"), (0, 0, -300))


def deck(s, width, key, name, inset, y, thickness, pockets=()):
    # Верх, основание и оба гиба огибают общие вертикальные оси.
    w, d, r = width-2*inset, 420-2*inset, 100-inset
    path = [
        Line((r, 0), (w-r, 0)), Arc((w-r, 0), (w, r), (w-r, r)),
        Line((w, r), (w, d)), Line((w, d), (0, d)), Line((0, d), (0, r)),
        Arc((0, r), (r, 0), (r, r)),
    ]
    s.panel(key, name, "walnut", plane="xz", origin=(inset, y, inset),
            width=w, height=d, thickness=thickness, outline=path, pockets=pockets,
            edges=[Band(i, "veneer", 0.6, thickness+2) for i in range(len(path))])


def case(s, width):
    deck(s, width, "top", "Столешница", 0, 728, 22,
         [Pocket((width/2, 375), 20, 8, "min", "Выборка снизу")])
    deck(s, width, "base", "Основание", 4, 550, 18)
    for side, label, center_x, angle, start_x, divider_x in (
        ("left", "Левая", 100, 180, 100, 282),
        ("right", "Правая", width-100, 270, width-300, width-300),
    ):
        s.bend("bend-"+side, label+" радиусная часть", "enamel", center=(center_x, 100),
               bottom=568, height=160, outer_radius=92, thickness=18,
               start_degrees=angle, arc_degrees=90,
               pockets=[Pocket((92*pi/4, 110), 12, 6, "max", "Внутренняя выборка")])
        s.panel("wing-"+side, label+" лицевая вставка", "enamel", plane="xy",
                origin=(start_x, 568, 8), width=200, height=160, thickness=18)
        s.panel("divider-"+side, label+" перегородка", "walnut", plane="yz",
                origin=(divider_x, 568, 26), width=160, height=368, thickness=18)

    # В эскизе боковины масштаб 1:2. U после отражения идёт по Y, V по Z.
    s.oriented("side-left", "Левая боковина", "enamel", origin=(8, 568, 100),
               rotation=(0.5, 0.5, 0.5, 0.5), width=80, height=156, thickness=18,
               scale=2, mirror=True, pockets=[Pocket((16, 45), 12, 6, "max", "Изнутри")])
    s.panel("side-right", "Правая боковина", "enamel", plane="yz", origin=(width-26, 568, 100),
            width=160, height=312, thickness=18)
    s.panel("back", "Задняя стенка", "walnut", plane="xy", origin=(26, 568, 394),
            width=width-52, height=160, thickness=18)


def legs(s, width):
    # Скруглённая пятка, плавное расширение к опорной площадке.
    profile = [
        Line((0, 0), (11, 0)), Arc((11, 0), (13, 2), (11, 2)),
        Line((13, 2), (22, 526)), Arc((22, 526), (26, 530), (26, 526), clockwise=True),
        Line((26, 530), (26, 548)), Arc((26, 548), (24, 550), (24, 548)),
        Line((24, 550), (0, 550)), Line((0, 550), (0, 0)),
    ]
    for row, name, z in (("front", "Передняя", 78), ("back", "Задняя", 342)):
        for side, label, x in (("left", "левая", 88), ("right", "правая", width-88)):
            s.solid(Turned(f"leg-{row}-{side}", f"{name} {label} ножка", "espresso",
                           profile=profile, origin=(x, 0, z), rotation=(-sqrt(0.5), 0, 0, sqrt(0.5))))


def drawer(s, width):
    # По 12,5 мм между коробом и перегородками, по 3 мм вокруг фасада.
    inset, wall, depth = 300+12.5, 14, 350
    box = width-2*inset
    for side, label, x in (("left", "Левая", inset), ("right", "Правая", width-inset-wall)):
        s.panel("drawer-"+side, label+" стенка ящика", "ash", plane="yz",
                origin=(x, 594, 26), width=108, height=depth, thickness=wall)
    inside = box-2*wall
    s.panel("drawer-back", "Задняя стенка ящика", "ash", plane="xy",
            origin=(inset+wall, 594, 26+depth-wall), width=inside, height=108, thickness=wall)
    s.panel("drawer-front", "Передняя стенка ящика", "ash", plane="xy",
            origin=(inset+wall, 594, 26), width=inside, height=108, thickness=wall,
            openings=[Circle((inside/2, 54), 2.5)])
    s.panel("drawer-bottom", "Дно ящика", "ash", plane="xz",
            origin=(inset, 586, 26), width=box, height=depth, thickness=8)
    face_width = width-606
    s.panel("face", "Фасад ящика", "walnut", plane="xy",
            origin=(303, 571, 8), width=face_width, height=154, thickness=18,
            openings=[Circle((face_width/2, 77), 2.5)],
            edges=[Band(i, "veneer", 0.6, 20) for i in range(4)])
    s.solid(Turned("knob", "Точёная ручка", "brass",
                   origin=(width/2, 648, 8), rotation=(0, 1, 0, 0),
                   profile=[
                       Line((0, 12), (2, 12)), Line((2, 12), (2, 0)),
                       Line((2, 0), (7, 0)), Line((7, 0), (7, 16)),
                       Arc((7, 16), (11, 20), (11, 16), clockwise=True),
                       Line((11, 20), (14, 20)), Arc((14, 20), (14, 30), (14, 25)),
                       Line((14, 30), (0, 30)), Line((0, 30), (0, 12)),
                   ]))


def construct(width: float) -> Model:
    if type(width) not in (int, float) or not isfinite(width) or width <= 658:
        raise ValueError("Недостаточная ширина для стенок короба и отверстия ручки")
    s = Scene("Консоль «Линия»", module_id="console")
    s.material("walnut", "Орех", "#A1623F")
    s.material("veneer", "Кромка орех", "#8A4F32")
    s.material("enamel", "Эмаль морской волны", "#225452")
    s.material("espresso", "Тёмный орех", "#482C23")
    s.material("brass", "Матовая латунь", "#DAAD61")
    s.material("ash", "Светлый ясень", "#DDBE90")
    case(s, width)
    legs(s, width)
    drawer(s, width)
    return s.build()


def build(width: float) -> dict:
    model = construct(width)
    return SLIDE.attach(model.scene, "slide", "Центральный ящик", origin=(width/2, 648, 8))
