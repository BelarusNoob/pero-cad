"""Сверка двух вариантов выдвижного узла и двух масштабов обработки по файлам B3D."""
from math import cos, dist, pi, sin, sqrt

from roundtrip import RoundTrip, cli, near


def expect(condition, message):
    if not condition:
        raise AssertionError(message)


def vector(actual, expected, tolerance=0.002):
    expect(dist(actual, expected) <= tolerance, f"Измерено {actual}, ожидалось {expected}")


def parts(report, ids, complete):
    expect(report["verified"] and report["profile"] == "10.13", "Не подтверждён формат B3D")
    expect(report["complete"] is complete and bool(report["limitations"]) != complete,
           f"Неверная полнота измерений. Ограничения {report['limitations']}")
    by_id = {p["id"]: p for p in report["parts"]}
    expect(by_id.keys() == ids and len(by_id) == len(report["parts"]), "Изменился состав деталей")
    return by_id


def check_profile(profile):
    # Начинаем с донной поверхности отверстия Ø4. Дуги галтели и обода разнонаправлены.
    points = [[0, 12], [2, 12], [2, 0], [7, 0], [7, 16], [11, 20], [14, 20], [14, 30], [0, 30]]
    arcs = {4: ([11, 16], True), 6: ([14, 25], False)}
    expect(len(profile) == len(points), "Изменилось число участков сечения ручки")
    for i, segment in enumerate(profile):
        vector(segment["start"], points[i])
        vector(segment["end"], points[(i+1) % len(points)])
        if i in arcs:
            center, clockwise = arcs[i]
            expect(segment["type"] == "arc" and segment["clockwise"] is clockwise,
                   "Изменилась дуга сечения ручки")
            vector(segment["center"], center)
        else:
            expect(segment["type"] == "line", "Изменился отрезок сечения ручки")


def measure_drawer(report, width):
    moving = {"side-left", "side-right", "front", "back", "bottom", "face", "knob"}
    by_id = parts(report, moving | {"support-left", "support-right"}, complete=True)
    slide, = report["slides"]
    expect(slide["id"] == "slide" and sorted(slide["movingIds"]) == sorted(moving),
           "Изменился состав подвижной группы")
    vector(slide["origin"], [width/2, 100, -20])
    vector(slide["delta"], [0, 0, -350])

    def bounds(key):
        box = by_id[key]["bounds"]
        return box["min"], box["max"]

    left, right = bounds("support-left"), bounds("support-right")
    near(right[1][0] - left[0][0], width)
    near(bounds("side-left")[0][0] - left[1][0], 12.5)
    near(right[0][0] - bounds("side-right")[1][0], 12.5)
    low, high = bounds("bottom")
    vector(low, [30.5, 30, -2])
    vector(high, [width-30.5, 38, 398])

    centers = {}
    for key, z, thickness in (("face", -20, 18), ("front", -2, 16)):
        panel = by_id[key]
        low, high = bounds(key)
        near(low[2], z)
        near(high[2]-low[2], thickness)
        vector(panel["worldMatrixColumnMajor"][8:11], [0, 0, 1], 1e-7)
        opening, = [s for s in panel["segments"] if s["type"] == "circle"]
        near(opening["radius"], 2.5)
        vector(opening["center"], [(high[0]+low[0])/2, 100, z])
        vector(opening["center"][:2], slide["origin"][:2])
        centers[key] = opening["center"]
    knob = by_id["knob"]
    expect(knob["type"] == 2001, "Ручка не записана телом вращения")
    turned = knob["turned"]
    vector(turned["origin"], centers["face"])
    vector(turned["axis"], [0, 0, -1], 1e-7)
    near(turned["outerRadius"], 19)
    vector(turned["min"], [width/2-19, 81, -50])
    vector(turned["max"], [width/2+19, 119, -20])
    check_profile(turned["profile"])
    return dict(slide=slide, openingCenters=centers, knobRadius=turned["outerRadius"])


def check_bend(panel):
    bend = panel["bend"]
    near(panel["thickness"], 16)
    vector(bend["center"], [10, 30, 20])
    near(bend["outerRadius"], 100)
    near(bend["startDegrees"], 315)
    near(bend["arcDegrees"], 120)
    # Минимум X на внутреннем ободе при 75°, максимум X внутри дуги при 0°.
    vector(panel["bounds"]["min"], [10+84*cos(5*pi/12), 30, 20-100/sqrt(2)])
    vector(panel["bounds"]["max"], [110, 210, 20+100*sin(5*pi/12)])
    cuts = sorted(panel["cuts"], key=lambda c: c["developmentCenter"][1])
    expected = [
        ("min", [25*pi, 40], 12, 6, [110, 70, 20], [-1, 0, 0]),
        ("max", [25*pi, 80], 12, 8, [94, 110, 20], [1, 0, 0]),
        (None, [50*pi, 140], 10, 16, None, None),
    ]
    for cut, (face, center, diameter, depth, entry, direction) in zip(cuts, expected, strict=True):
        expect(cut["type"] == "TFurnCut" and cut["face"] == face, "Изменена сторона выборки на гибе")
        vector(cut["developmentCenter"], center)
        near(cut["diameter"], diameter)
        near(cut["depth"], depth)
        expect(cut["entry"] is None and cut["direction"] is None,
               "Расчётное положение на цилиндре выдано за измеренное")
        if face is None:
            expect(cut["calculated"] is None, "Задана неизвестная сторона сквозной выборки")
        else:
            vector(cut["calculated"]["entry"], entry)
            vector(cut["calculated"]["direction"], direction, 1e-7)


def measure_machining(report, scale):
    by_id = parts(report, {"face", "round"}, complete=False)
    expect(not report["slides"], "Обнаружено незаданное движение")
    expect(len(report["limitations"]) == 2 and
           any("round" in t and "Мировые координаты" in t for t in report["limitations"]) and
           any("round" in t and "сторона входа" in t for t in report["limitations"]),
           "Не указаны ограничения измерений на гибе")
    check_bend(by_id["round"])

    # После поворота U направлена вдоль Y, V вдоль Z, а толщина вдоль X.
    # Отражение меняет U на (100-U), затем масштабируются только координаты в плоскости.
    panel = by_id["face"]
    vector(panel["worldMatrixColumnMajor"], [0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 400, 5, 7, 1], 1e-7)
    near(panel["thickness"], 16)
    cut, = panel["cuts"]
    expect(cut["type"] == "TFurnCut" and cut["face"] == "max", "Изменена сторона выборки")
    near(cut["diameter"], 8)
    near(cut["depth"], 10)
    vector(cut["entry"], [416, 5+60*scale, 7+35*scale])
    vector(cut["direction"], [-1, 0, 0], 1e-7)

    outer, inner = sorted(panel["edges"], key=lambda e: e["contourIndex"])
    for edge, contour, segment, thickness, width in ((outer, 0, 1, 1, 23), (inner, 1, 0, 0.5, 21)):
        expect(edge["contourIndex"] == contour and edge["segmentIndex"] == segment and
               edge["material"] == "Кромка", "Кромка изменила привязку или материал")
        near(edge["thickness"], thickness)
        near(edge["width"], width)
    arc = panel["segments"][outer["nativeIndex"]]
    circle = panel["segments"][inner["nativeIndex"]]
    expect(arc["type"] == "arc" and circle["type"] == "circle", "Кромки не на дуге и вырезе")
    expect(arc["clockwise"] is False, "Изменилось направление дуги в файле")
    radius = 100*scale
    near(arc["radius"], radius)
    vector(arc["center"], [400, 5+radius, 7])
    vector(arc["start"], [400, 5+radius, 7+radius])
    vector(arc["end"], [400, 5, 7])
    near(circle["radius"], 6)
    vector(circle["center"], [400, 5+80*scale, 7+25*scale])
    return dict(entry=cut["entry"], openingCenter=circle["center"], arcRadius=arc["radius"],
                complete=report["complete"], limitations=report["limitations"])


def check(directory, image=None):
    trip = RoundTrip(directory, image)
    result = {}
    for example, values, measure, changed in (
        ("drawer", (500, 680), measure_drawer, "support-right"),
        ("machining", (1, 2), measure_machining, "face"),
    ):
        for value in values:
            stem = f"{example}-{value}"
            report, digest = trip.measure(example, value, stem)
            result[stem] = {**measure(report, value), "sha256": digest}
        first, second = values
        result[f"{example}RejectedPriorVersion"] = trip.reject_prior(
            f"{example}-{second}", f"{example}-{first}", changed)
    trip.save(result)


if __name__ == "__main__":
    cli(__doc__, check)
