"""Запуск доверенного примера, запись B3D и независимое чтение на хосте."""
import json
from argparse import ArgumentParser
from hashlib import sha256
from math import isclose
from os import environ
from pathlib import Path
from subprocess import PIPE, run
from sys import executable

ROOT = Path(__file__).resolve().parents[1]


def near(value, expected):
    if not isclose(value, expected, abs_tol=0.002, rel_tol=0):
        raise AssertionError(f"Измерено {value}, ожидалось {expected}")


class RoundTrip:
    def __init__(self, directory, image=None):
        self.exporter = Path(environ["BAZIS_B3D_EXPORTER"]).resolve(strict=True)
        self.directory = directory.resolve()
        self.directory.mkdir(parents=True, exist_ok=False)
        # Образ содержит ядро. Снаружи монтируем только проверенные примеры.
        self.prefix = [executable] if image is None else [
            "docker", "run", "--rm", "--pull=never", "--network", "none", "--read-only",
            "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit", "64",
            "--memory", "1g", "--cpus", "1", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
            "--mount", f"type=bind,src={ROOT / 'examples'},dst=/app/examples,readonly",
            image, "python",
        ]

    def _readback(self, source, file, *, check):
        return run(["node", "--import", "tsx", "readback.ts", self.directory / f"{source}.json",
                    self.directory / f"{file}.b3d"], cwd=ROOT, timeout=30, check=check,
                   stdout=PIPE, stderr=None if check else PIPE)

    def measure(self, example, value, stem):
        source = self.directory / f"{stem}.json"
        file = source.with_suffix(".b3d")
        data = run(self.prefix + ["-B", "-m", f"examples.{example}", str(value)],
                   cwd=ROOT, stdout=PIPE, check=True, timeout=120).stdout
        source.write_bytes(data)
        run([self.exporter, file], cwd=ROOT, input=data, check=True, timeout=30)
        receipt = self._readback(stem, stem, check=True).stdout
        source.with_suffix(".measured.json").write_bytes(receipt)
        return json.loads(receipt), sha256(file.read_bytes()).hexdigest()

    def reject_prior(self, current, previous, changed_id):
        mismatch = self._readback(current, previous, check=False)
        error = mismatch.stderr.decode("utf-8").strip()
        if mismatch.returncode != 1 or f"«{changed_id}»" not in error:
            raise AssertionError(f"Не подтверждено расхождение детали «{changed_id}». {error}")
        return error

    def save(self, report):
        result = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
        (self.directory / "report.json").write_text(result + "\n", encoding="utf-8")
        print(result)


def cli(description, check):
    parser = ArgumentParser(description=description)
    parser.add_argument("directory", type=Path, help="Новый каталог результатов")
    parser.add_argument("--image", help="Локальный образ доверенного вычислительного модуля")
    options = parser.parse_args()
    check(options.directory, options.image)
