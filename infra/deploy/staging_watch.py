#!/usr/bin/env python3
"""Install the checked staging revision inside CT116."""

import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
from tempfile import NamedTemporaryFile

from watch import (
    Registry, ReleaseError, Runtime, atomic_json, check, lock, now, record, sync_directory,
)

ROOT = Path("/opt/pero-cad-staging")
DOCKER_AUTH = Path("/root/.docker/config.json")
PHASES = {"reserving", "switching", "opening"}


class StagingRuntime(Runtime):
    def __init__(self, root):
        super().__init__(root, drain_seconds=90, staging=True)

    def start_database(self):
        self.execute([*self.database, "up", "-d", "--wait", "--wait-timeout", "60", "postgres"],
                     "Start staging PostgreSQL", timeout=300)

    def open_gate(self):
        if self.pg("SELECT to_regclass('public.web_release_gate') IS NOT NULL;\n") == "t":
            self.gate(False)

    def backup(self):
        target = self.root / "state/pre-deploy.dump"
        dump = [*self.database, "exec", "-T", "postgres", "sh", "-ec",
                'exec pg_dump -w -Fc --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"']
        with NamedTemporaryFile(dir=target.parent, delete=False) as stream:
            draft = Path(stream.name)
            try:
                subprocess.run(dump, cwd=self.root, env=self.env, stdout=stream, stderr=subprocess.DEVNULL,
                               check=True, timeout=180)
                stream.flush()
                os.fsync(stream.fileno())
                check(stream.tell() > 0, "The staging PostgreSQL dump is empty.")
                os.replace(draft, target)
                sync_directory(target.parent)
            except (OSError, subprocess.SubprocessError):
                raise ReleaseError("Could not back up staging PostgreSQL.") from None
            finally:
                draft.unlink(missing_ok=True)

    def running_pair(self, release):
        running = super().running_pair(release)
        for name, container in running.items():
            status = self.execute(["docker", "inspect", "--format", "{{.State.Health.Status}}", container],
                                  f"Check staging {name} health")
            check(status == "healthy", f"Staging {name} is not healthy.")
        return running

    def stop_site(self):
        if self.file.is_file():
            self.execute([*self.compose, "stop", "web", "opencode"], "Stop staging web and OpenCode")


class StagingWatcher:
    def __init__(self, root, registry, runtime):
        self.registry, self.runtime = registry, runtime
        self.path = root / "state/watch.json"
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {"schema": 1}
        check(self.state.get("schema") == 1, "Unknown staging watcher state format.")
        for key in ("current", "previous"):
            if self.state.get(key):
                record(self.state[key], staging=True)
        if pending := self.state.get("pending"):
            check(pending["phase"] in PHASES, "Unknown interrupted staging phase.")
            record(pending["release"], staging=True)

    def save(self):
        atomic_json(self.path, self.state)

    def finish(self, candidate, status, error=None):
        self.state.pop("pending", None)
        last = {"revision": candidate["revision"], "manifestDigest": candidate["manifestDigest"],
                "status": status, "at": now()}
        if error:
            last["error"] = str(error)
        self.state["last"] = last
        self.save()
        return f'{status} {candidate["revision"]}'

    def recover(self, error=None):
        pending = self.state["pending"]
        candidate, phase = pending["release"], pending["phase"]
        if phase == "opening":
            self.runtime.open_gate()
            return self.finish(candidate, "deployed")
        if phase == "reserving":
            self.runtime.open_gate()
            return self.finish(candidate, "retry", error)

        if current := self.state.get("current"):
            try:
                self.runtime.images(current, pull=False)
                self.runtime.install(current)
                self.runtime.open_gate()
            except ReleaseError:
                pass
            else:
                return self.finish(candidate, "rolled_back", error)
        self.runtime.stop_site()
        self.runtime.open_gate()
        return self.finish(candidate, "stopped", error)

    def run(self, force_retry=False):
        if self.state.get("pending"):
            self.runtime.start_database()
            return self.recover("Interrupted staging deployment.")

        candidate = self.registry.at_pointer()
        current = self.state.get("current")
        digest = candidate["manifestDigest"]
        last = self.state.get("last", {})
        if not force_retry:
            if current and current["manifestDigest"] == digest:
                try:
                    self.runtime.running_pair(current)
                except ReleaseError:
                    return self.restart(current)
                return f'Current {current["revision"]}'
            if last.get("manifestDigest") == digest and last.get("status") in {"rolled_back", "stopped"}:
                return f'Rejected {candidate["revision"]}. Use --force-retry after resolving the failure.'

        try:
            self.runtime.images(candidate)
            self.runtime.start_database()
        except ReleaseError as error:
            self.finish(candidate, "retry", error)
            raise
        self.state["pending"] = {"release": candidate, "phase": "reserving"}
        self.save()
        try:
            if current and not self.runtime.gate_when_idle():
                return self.finish(candidate, "deferred")
            self.runtime.backup()
            self.state["pending"]["phase"] = "switching"
            self.save()
            self.runtime.install(candidate)
        except ReleaseError as error:
            self.recover(error)
            raise

        if current and current["manifestDigest"] != digest:
            self.state["previous"] = current
        self.state["current"] = candidate
        self.state["pending"]["phase"] = "opening"
        self.save()
        return self.recover()

    def restart(self, current):
        try:
            self.runtime.images(current, pull=False)
            self.runtime.start_database()
            self.runtime.install(current)
            self.runtime.open_gate()
        except ReleaseError as error:
            self.finish(current, "retry", error)
            raise
        return self.finish(current, "restarted")

    def status(self):
        result = self.state.copy()
        current = result.get("current")
        result["running"] = None
        if current:
            try:
                result["running"] = {
                    "revision": current["revision"], "web": current["web"], "opencode": current["opencode"],
                    "containers": self.runtime.running_pair(current),
                }
            except ReleaseError:
                pass
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--status", action="store_true")
    options.add_argument("--force-retry", action="store_true")
    args = parser.parse_args()
    try:
        check(os.geteuid() == 0 and socket.gethostname() == "pero-cad-staging", "Run inside CT116 as root.")
        state = ROOT / "state"
        registry = Registry(DOCKER_AUTH, staging=True)
        runtime = StagingRuntime(ROOT)
        if args.status:
            print(json.dumps(StagingWatcher(ROOT, registry, runtime).status(), indent=2))
        else:
            with lock(state / "watch.lock") as locked:
                if locked:
                    print(StagingWatcher(ROOT, registry, runtime).run(args.force_retry), flush=True)
        return 0
    except ReleaseError as error:
        print(str(error), flush=True)
    except (OSError, ValueError, KeyError, TypeError):
        print("The staging configuration, registry response, or watcher state is invalid.", flush=True)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
