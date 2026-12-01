import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest


@unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "Linux registry tools")
class RegistryToolDownloadTests(unittest.TestCase):
    def test_release_download_retries_with_a_fresh_url(self):
        script = Path(__file__).with_name("install-registry-tools.sh")
        with TemporaryDirectory() as folder:
            root = Path(folder)
            bin_path = root / "bin"
            bin_path.mkdir()
            commands = {
                "curl": """#!/usr/bin/env python3
import os
from pathlib import Path
import sys
log = Path(os.environ["PERO_DOWNLOAD_PROBE"])
args = sys.argv[1:]
url = next(arg for arg in args if arg.startswith("https://"))
seen = log.read_text().splitlines() if log.exists() else []
log.write_text("\\n".join([*seen, url]) + "\\n")
if not seen:
    sys.exit(22)
Path(args[args.index("--output") + 1]).write_bytes(b"test archive")
""",
                "sha256sum": "#!/bin/sh\ncat >/dev/null\n",
                "tar": "#!/bin/sh\ntest -s \"$2\"\n",
            }
            for name, body in commands.items():
                target = bin_path / name
                target.write_text(body)
                target.chmod(0o755)
            log = root / "requests"
            github_path = root / "github-path"
            run = subprocess.run(
                ["bash", str(script.resolve()), "--oras-only"],
                env={**os.environ, "PATH": str(bin_path) + os.pathsep + os.environ["PATH"],
                     "RUNNER_TEMP": folder, "GITHUB_PATH": str(github_path), "PERO_DOWNLOAD_PROBE": str(log)},
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            first, second = log.read_text().splitlines()
            self.assertNotEqual(first, second)
            self.assertEqual(first.split("?", 1)[0], second.split("?", 1)[0])
            self.assertEqual(github_path.read_text().strip(), str(root / "pero-registry-bin"))
