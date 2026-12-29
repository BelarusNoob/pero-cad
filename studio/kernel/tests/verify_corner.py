"""Сверка с реальными файлами. Тест использует только доверенный пример в репозитории."""
from math import dist, hypot

from roundtrip import RoundTrip, cli, near


def measure(report, radius):
    if not report["complete"] or not report["verified"]:
        raise AssertionError(report["limitations"])
    by_id = {part["id"]: part for part in report["parts"]}
    if set(by_id) != {"bend", "shelf", "return"}:
        raise AssertionError("Состав изменился")
    shelf = by_id["shelf"]
    bend = by_id["bend"]["bend"]
    near(bend["outerRadius"], radius + 20)
    near(bend["arcDegrees"], 90)
    near(bend["startDegrees"], 0)
    near(dist(bend["center"], [130, 65, -80]), 0)
    near(bend["outerRadius"] - by_id["bend"]["thickness"] - radius, 2)
    circle, = [e for e in shelf["segments"] if e["type"] == "circle"]
    near(dist(circle["center"], [215, 185, 10]), 0)
    near(circle["radius"], 16)
    band, = shelf["edges"]
    near(band["thickness"], 0.5)
    near(band["width"], 22)
    arc = shelf["segments"][band["nativeIndex"]]
    if arc["type"] != "arc":
        raise AssertionError("Кромка сместилась с дуги")
    near(arc["radius"], radius)
    near(dist(arc["center"], [130, 185, -80]), 0)
    pocket, = shelf["cuts"]
    if pocket["type"] != "TFurnCut":
        raise AssertionError("Изменился вид обработки")
    near(pocket["diameter"], 8)
    near(pocket["depth"], 10)
    near(dist(pocket["direction"], [0, -1, 0]), 0)
    x, y, z = pocket["entry"]
    near(y, 203)
    near(x-130, z+80)
    near(radius - hypot(x-130, z+80), 40)
    return pocket["entry"]


def check(directory, image=None):
    trip = RoundTrip(directory, image)
    report = {}
    entries = []
    for r in (300, 360):
        measured, digest = trip.measure("corner", r, f"r{r}")
        entry = measure(measured, r)
        entries.append(entry)
        report[str(r)] = {"entry": entry, "sha256": digest}
    report["motionMm"] = dist(*entries)
    near(report["motionMm"], 60)
    report["rejectedPriorVersion"] = trip.reject_prior("r360", "r300", "shelf")
    trip.save(report)


if __name__ == "__main__":
    cli(__doc__, check)
