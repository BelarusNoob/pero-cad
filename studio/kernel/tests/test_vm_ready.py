"""Вход гостя запускается отдельным файлом, до загрузки пакета геометрии."""
from contextlib import redirect_stderr, redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location, spec_from_loader
from io import BytesIO, StringIO
from pathlib import Path
import json
import sys
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch


entry = Path(__file__).resolve().parents[1] / "pero_geometry" / "execute.py"
spec = spec_from_file_location("guest", entry)
guest = module_from_spec(spec)
spec.loader.exec_module(guest)


class GuestProtocol(TestCase):
    def setUp(self):
        self.input = BytesIO(b'{"version":1,"params":{},"source":"def build(): return {}"}\n')
        self.out, self.err = StringIO(), StringIO()
        self.enterContext(redirect_stdout(self.out))
        self.enterContext(redirect_stderr(self.err))
        self.enterContext(patch.object(sys, "stdin", SimpleNamespace(buffer=self.input)))
        self.enterContext(patch.object(sys, "argv", [str(entry), "--vm"]))
        self.enterContext(patch.object(sys, "path", sys.path.copy()))
        self.verify = self.enterContext(patch.object(guest, "verify_runtime"))

    def test_missing_kernel_exits_before_readiness_and_does_not_consume_request(self):
        for dependencies in (
                {"pero_geometry": None},
                {"pero_geometry": SimpleNamespace(Model=dict), "cadquery": None},
                {"pero_geometry": SimpleNamespace(), "cadquery": SimpleNamespace()}):
            with self.subTest(dependencies=dependencies), patch.dict(sys.modules, dependencies):
                with self.assertRaises(SystemExit) as failure:
                    guest.main()
                self.assertNotEqual(failure.exception.code, 0)
                self.assertEqual(self.out.getvalue(), "")
                self.assertEqual(self.input.tell(), 0)
                self.verify.assert_called_once()
                self.verify.reset_mock()

    def test_vm_warms_both_dependencies_quietly_before_reading_one_packet(self):
        # Подменяем только зависимости гостя. Порядок проверяем в момент импорта.
        observed = []
        self.input = sys.stdin.buffer = BytesIO(self.input.getvalue() + b'{}\n')

        class Libraries:
            def find_spec(self, name, path, target=None):
                if name in ("pero_geometry", "cadquery"):
                    return spec_from_loader(name, self)

            def create_module(self, spec):
                return None

            def exec_module(loader, module):
                observed.append((module.__name__, self.verify.call_count,
                                 self.input.tell(), self.out.getvalue()))
                print("Сообщение при импорте")
                print("Диагностика при импорте", file=sys.stderr)
                module.Model = type("Model", (), {})

        with patch.dict(sys.modules), patch.object(sys, "meta_path", [Libraries(), *sys.meta_path]):
            sys.modules.pop("pero_geometry", None)
            sys.modules.pop("cadquery", None)
            guest.main()
        self.assertCountEqual(observed, [("pero_geometry", 1, 0, ""), ("cadquery", 1, 0, "")])
        self.assertEqual(self.input.read(), b'{}\n')
        self.assertEqual(self.err.getvalue(), "")
        self.assertEqual(self.out.getvalue(), 'PERO_READY\nPERO_RESULT {"ok":true,"scene":{}}\n')

    def test_refused_environment_exits_before_import_and_before_input(self):
        self.verify.side_effect = SystemExit("unavailable")
        with patch.dict(sys.modules, {"pero_geometry": None, "cadquery": None}):
            with self.assertRaisesRegex(SystemExit, "unavailable"):
                guest.main()
        self.assertEqual(self.out.getvalue(), "")
        self.assertEqual(self.input.tell(), 0)

    def test_invalid_packet_cannot_run_the_payload(self):
        sys.stdin.buffer = BytesIO(b'{"version":2,"params":{},"source":"raise RuntimeError()"}\n')
        libs = {"pero_geometry": SimpleNamespace(Model=dict), "cadquery": SimpleNamespace()}
        with patch.dict(sys.modules, libs):
            guest.main()
        ready, response = self.out.getvalue().splitlines()
        self.assertEqual(ready, "PERO_READY")
        self.assertTrue(response.startswith("PERO_RESULT "))
        result = json.loads(response.removeprefix("PERO_RESULT "))
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "geometry")

    def test_direct_mode_validates_input_even_if_kernel_is_unavailable(self):
        sys.argv.pop()
        sys.stdin.buffer = BytesIO(b"{\n")
        with patch.dict(sys.modules, {"pero_geometry": None, "cadquery": None}):
            guest.main()
        self.verify.assert_called_once()
        result = json.loads(self.out.getvalue())
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input")
