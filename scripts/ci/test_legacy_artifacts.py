import unittest
from unittest.mock import patch

import legacy_artifacts as migration
from registry import OPENCODE, RELEASE, WEB, registry_ref


class ArtifactMigrationTest(unittest.TestCase):
    def setUp(self):
        self.entry = migration.LEGACY[0]
        self.artifact = {"id": self.entry.artifact, "digest": self.entry.zip_digest, "size_in_bytes": 162346120}
        self.web = self.entry.web_digest
        self.release = self.entry.release_digest
        self.opencode = "sha256:" + "3" * 64

    def test_absent_archive_skips_registry_and_delete(self):
        with patch.object(migration, "original_artifact", return_value=None), \
             patch.object(migration, "published_copy") as readback, patch.object(migration, "github") as github, \
             patch("builtins.print"):
            migration.remove_copy(self.entry)
            readback.assert_not_called()
            github.assert_not_called()

    def test_only_deletes_the_exact_archive_after_readback(self):
        with patch.object(migration, "original_artifact", return_value=self.artifact), \
             patch.object(migration, "published_copy", return_value=self.web) as readback, \
             patch.object(migration, "github") as github, patch("builtins.print"):
            migration.remove_copy(self.entry)
            readback.assert_called_once_with(self.entry)
            github.assert_called_once_with("--method", "DELETE", f"{migration.API}/artifacts/{self.entry.artifact}")

    def test_failed_readback_cannot_delete(self):
        with patch.object(migration, "original_artifact", return_value=self.artifact), \
             patch.object(migration, "published_copy", side_effect=ValueError("missing immutable release")), \
             patch.object(migration, "github") as github:
            with self.assertRaisesRegex(ValueError, "missing immutable release"):
                migration.remove_copy(self.entry)
            github.assert_not_called()

    def test_real_historical_release_contract_is_validated_before_removal(self):
        entry = self.entry
        run = {
            "head_sha": entry.revision, "head_branch": "main", "event": "push",
            "path": ".github/workflows/ci.yml", "status": "completed", "conclusion": "success",
        }
        web_ref = registry_ref(WEB, self.web)
        payload = {"revision": entry.revision, "web": web_ref, "opencode": registry_ref(OPENCODE, self.opencode)}
        with patch.object(migration, "metadata", return_value=run), \
             patch.object(migration, "verify_job") as jobs, \
             patch.object(migration, "resolve", side_effect=[self.release, self.web, self.opencode]), \
             patch.object(migration, "read_release", return_value=payload), \
             patch.object(migration, "remote_image_labels") as labels:
            self.assertEqual(migration.published_copy(entry), self.web)
            self.assertEqual([call.args[1] for call in jobs.call_args_list], [entry.browser, entry.publisher])
            labels.assert_called_once_with(WEB, self.web, revision=entry.revision)

    def test_unverified_old_step_stops_before_registry_lookup(self):
        entry = self.entry
        job = {"run_id": entry.run, "name": "Browser", "status": "completed", "conclusion": "success",
               "steps": [{"name": "acceptance", "status": "completed", "conclusion": "skipped"}]}
        with patch.object(migration, "metadata", return_value=job):
            with self.assertRaisesRegex(ValueError, "lacks a successful"):
                migration.verify_job(entry.run, entry.browser, "Browser", ("acceptance",))


if __name__ == "__main__":
    unittest.main()
