"""Вход одноразового вычислителя. Граница изоляции — внешняя ВМ или runsc."""
import json
import os
import sys
from contextlib import redirect_stdout, redirect_stderr


def verify_runtime():
    # Диагностика ошибочного запуска. Доверенный хост отдельно проверяет среду и образ.
    if (sys.platform != "linux" or not sys.flags.isolated or os.getuid() != 65532
            or os.getgid() != 65532 or os.getcwd() != "/app"
            or not os.statvfs("/").f_flag & os.ST_RDONLY
            or set(os.listdir("/sys/class/net")) - {"lo"}):
        raise SystemExit("Требуется отдельная среда расчёта без сети и записи в корневой раздел")


def invalid_number(_):
    raise ValueError("Числа должны быть конечными")


def process(line):
    packet = json.loads(line, parse_constant=invalid_number)
    if (not isinstance(packet, dict) or set(packet) != {"version", "source", "params"}
            or type(packet["version"]) is not int or packet["version"] != 1
            or not isinstance(packet["source"], str) or not packet["source"].strip()
            or not isinstance(packet["params"], dict)):
        raise ValueError("Ожидаются версия протокола, программа и параметры")
    # Здесь нет доступа к состоянию приложения. Вход доступен только в одноразовой среде.
    namespace = {"__name__": "furniture"}
    with open(os.devnull, "w") as sink, redirect_stdout(sink), redirect_stderr(sink):
        from pero_geometry import Model
        code = compile(packet["source"], "<изделие>", "exec")
        exec(code, namespace)
        build = namespace.get("build")
        if not callable(build):
            raise ValueError("В программе нужна функция build с именованными параметрами")
        result = build(**packet["params"])
        if isinstance(result, Model):
            result = result.scene
        if not isinstance(result, dict):
            raise ValueError("Функция build должна вернуть модель или описание сцены")
        return {"ok": True, "scene": result}


def main():
    verify_runtime()
    vm = sys.argv[1:] == ["--vm"]
    sys.path.insert(0, "/app")
    if vm:
        # Готовность означает, что доверенное ядро загрузилось. Самого задания ещё нет.
        with open(os.devnull, "w") as sink, redirect_stdout(sink), redirect_stderr(sink):
            try:
                from pero_geometry import Model
                import cadquery
            except Exception:
                raise SystemExit(1) from None
        print("PERO_READY", flush=True)
    try:
        # Один запрос на процесс. Лимит относится к передаче данных, не к форме мебели.
        line = sys.stdin.buffer.readline((4 << 20) + 1)
        if not line.endswith(b"\n") or len(line) > (4 << 20):
            raise ValueError("Неполное или слишком большое задание")
        payload = process(line)
        encoded = json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    except SyntaxError as error:
        reply = {"ok": False, "code": "syntax", "error": "Ошибка синтаксиса"}
        if error.lineno and error.lineno > 0:
            reply["line"] = error.lineno
        encoded = json.dumps(reply)
    except Exception as error:
        # Номер строки только из самой программы, без отображения путей или трассировки.
        kind = "build"
        if isinstance(error, json.JSONDecodeError):
            kind = "input"
        elif isinstance(error, ValueError):
            kind = "geometry"
        code = str(error)[:320] if isinstance(error, (ValueError, KeyError, TypeError)) else type(error).__name__
        reply = {"ok": False, "code": kind, "error": code or "Не удалось построить модель"}
        frame = error.__traceback__
        while frame:
            if frame.tb_frame.f_code.co_filename == "<изделие>":
                reply["line"] = frame.tb_lineno
            frame = frame.tb_next
        encoded = json.dumps(reply)
    print(("PERO_RESULT " if vm else "") + encoded, flush=True)


if __name__ == "__main__":
    main()
