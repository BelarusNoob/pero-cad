"""Сверка с реальными файлами. Тест использует только доверенный пример в репозитории."""
import json
from argparse import ArgumentParser
from hashlib import sha256
from math import dist, hypot, isclose
from os import environ
from pathlib import Path
from subprocess import PIPE, run
from sys import executable

ROOT = Path(__file__).resolve().parents[1]


def near(value, expected):
    if not isclose(value, expected, abs_tol=0.002, rel_tol=0):
        raise AssertionError(f"Измерено {value}, ожидалось {expected}")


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
    exporter = Path(environ["BAZIS_B3D_EXPORTER"]).resolve(strict=True)
    directory = directory.resolve()
    directory.mkdir(parents=True, exist_ok=False)
    report = {}
    entries = []
    for r in (300, 360):
        source = directory / f"r{r}.json"
        file = source.with_suffix(".b3d")
        # Образ содержит ядро. Снаружи монтируем только проверенный пример.
        prefix = [executable] if image is None else [
            "docker", "run", "--rm", "--pull=never", "--network", "none", "--read-only",
            "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit", "64",
            "--memory", "1g", "--cpus", "1", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
            "--mount", f"type=bind,src={ROOT / 'examples'},dst=/app/examples,readonly",
            image, "python",
        ]
        data = run(prefix + ["-B", "-m", "examples.corner", str(r)],
                   cwd=ROOT, stdout=PIPE, check=True, timeout=120).stdout
        source.write_bytes(data)
        run([exporter, file], cwd=ROOT, input=data, check=True, timeout=30)
        receipt = run(["node", "--import", "tsx", "readback.ts", source, file],
                      cwd=ROOT, stdout=PIPE, check=True, timeout=30).stdout
        source.with_suffix(".measured.json").write_bytes(receipt)
        entry = measure(json.loads(receipt), r)
        entries.append(entry)
        report[str(r)] = {"entry": entry, "sha256": sha256(file.read_bytes()).hexdigest()}
    report["motionMm"] = dist(*entries)
    near(report["motionMm"], 60)
    # Отрицательный контроль — выдача старой редакции после правки.
    mismatch = run(["node", "--import", "tsx", "readback.ts", directory / "r360.json",
                    directory / "r300.b3d"], cwd=ROOT, capture_output=True, timeout=30)
    if mismatch.returncode != 1 or "shelf" not in mismatch.stderr.decode("utf-8"):
        raise AssertionError("Не обнаружено расхождение полки с ожидаемым результатом")
    report["rejectedPriorVersion"] = mismatch.stderr.decode("utf-8").strip()
    result = json.dumps(report, ensure_ascii=False, indent=2)
    (directory / "report.json").write_text(result + "\n", encoding="utf-8")
    print(result)


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Новый каталог результатов")
    parser.add_argument("--image", help="Локальный образ доверенного вычислительного модуля")
    options = parser.parse_args()
    check(options.directory, options.image)
