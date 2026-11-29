from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, call

from staging_watch import StagingWatcher
from watch import Registry, ReleaseError, hash_bytes
from test_watch import artifact, release


def candidate(letter):
    value = release(letter)
    for key in ("web", "opencode"):
        value[key] = value[key].replace("/pero-cad-", "/pero-cad-staging-")
    return value


class StagingWatcherTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "state").mkdir()
        self.registry = Mock()
        self.runtime = Mock()
        self.watcher = StagingWatcher(self.root, self.registry, self.runtime)
        self.old, self.new = candidate("a"), candidate("b")
        self.registry.at_pointer.return_value = self.new

    def test_registry_only_reads_staging_pointer_and_images(self):
        fields = candidate("a")
        del fields["manifestDigest"]
        raw, blob = artifact(fields)
        request = Mock(side_effect=[
            (200, {"docker-content-digest": hash_bytes(raw)}, raw), (200, {}, blob),
        ])
        result = Registry(self.root / "auth.json", request, staging=True).at_pointer()
        self.assertEqual(result["revision"], fields["revision"])
        self.assertIn("/pero-cad-staging-release/manifests/staging", request.call_args_list[0].args[0])
        production, production_blob = artifact()
        request.side_effect = ([
            (200, {"docker-content-digest": hash_bytes(production)}, production), (200, {}, production_blob),
        ])
        with self.assertRaisesRegex(ReleaseError, "reference"):
            Registry(self.root / "auth.json", request, staging=True).at_pointer()

    def test_first_install_and_poll_are_idempotent(self):
        self.watcher.run()
        self.assertEqual(self.watcher.state["current"], self.new)
        self.watcher = StagingWatcher(self.root, self.registry, self.runtime)
        self.watcher.run()
        self.runtime.install.assert_called_once_with(self.new)
        self.runtime.backup.assert_called_once()
        self.runtime.gate_when_idle.assert_not_called()

    def test_matching_pointer_restarts_stopped_pair_without_a_release_switch(self):
        self.watcher.state["current"] = self.new
        self.runtime.running_pair.side_effect = ReleaseError("web is stopped")
        self.watcher.run()
        self.runtime.install.assert_called_once_with(self.new)
        self.runtime.images.assert_called_once_with(self.new, pull=False)
        self.runtime.gate_when_idle.assert_not_called()
        self.runtime.backup.assert_not_called()
        self.assertEqual(self.watcher.state["last"]["status"], "restarted")

    def test_busy_site_defers_without_backup_or_restart(self):
        self.watcher.state["current"] = self.old
        self.runtime.gate_when_idle.return_value = False
        self.watcher.run()
        self.assertEqual(self.watcher.state["last"]["status"], "deferred")
        self.assertEqual(self.watcher.state["current"], self.old)
        self.runtime.install.assert_not_called()
        self.runtime.backup.assert_not_called()
        self.runtime.gate_when_idle.return_value = True
        self.watcher.run()
        self.runtime.install.assert_called_once_with(self.new)
        self.assertEqual(self.watcher.state["previous"], self.old)

    def test_failed_start_rolls_back_and_failed_digest_is_not_retried(self):
        self.watcher.state["current"] = self.old
        self.runtime.install.side_effect = [ReleaseError("candidate not ready"), None]
        with self.assertRaisesRegex(ReleaseError, "candidate not ready"):
            self.watcher.run()
        self.assertEqual(self.runtime.install.call_args_list, [call(self.new), call(self.old)])
        self.assertEqual(self.watcher.state["current"], self.old)
        self.assertEqual(self.watcher.state["last"]["status"], "rolled_back")
        self.assertNotIn("pending", self.watcher.state)
        self.watcher.run()
        self.assertEqual(self.runtime.install.call_count, 2)

    def test_failed_rollback_stops_stage_and_preserves_backup(self):
        self.watcher.state["current"] = self.old
        self.runtime.install.side_effect = ReleaseError("site not ready")
        with self.assertRaises(ReleaseError):
            self.watcher.run()
        self.runtime.stop_site.assert_called_once()
        self.runtime.backup.assert_called_once()
        self.assertEqual(self.watcher.state["last"]["status"], "stopped")

    def test_interrupted_switch_is_recovered_before_reading_registry(self):
        self.watcher.state.update(current=self.old, pending={"release": self.new, "phase": "switching"})
        self.watcher.save()
        self.watcher = StagingWatcher(self.root, self.registry, self.runtime)
        self.watcher.run()
        self.registry.at_pointer.assert_not_called()
        self.runtime.install.assert_called_once_with(self.old)
        self.assertEqual(self.watcher.state["last"]["status"], "rolled_back")

    def test_starting_latest_after_backup_failure_remains_retryable(self):
        self.watcher.state["current"] = self.old
        self.runtime.backup.side_effect = [ReleaseError("backup failed"), None]
        with self.assertRaisesRegex(ReleaseError, "backup failed"):
            self.watcher.run()
        self.runtime.install.assert_not_called()
        self.runtime.open_gate.assert_called_once()
        self.watcher.run()
        self.runtime.install.assert_called_once_with(self.new)
