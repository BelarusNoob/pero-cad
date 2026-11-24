import io
import json
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import registry
from registry import (
    IMAGE_TYPE, OPENCODE, PLATFORM, REGISTRY, RELEASE, SOURCE, WEB, image_labels, inspect_archive,
    only_managed, plan_retention, sha256,
)


def digest(number):
    return f"sha256:{number:064x}"


def revision(number):
    return f"{number:040x}"


class RetentionTest(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 11, 24, tzinfo=timezone.utc)
        self.old = self.now - timedelta(days=9)
        self.recent = self.now - timedelta(days=1)

    def release(self, number, *tags, created=None):
        return number, digest(number), (f"sha-{revision(number)}", *tags), created or self.old

    def image(self, number, *tags, created=None):
        return number, digest(number), (f"sha-{revision(number)}", *tags), created or self.old

    def payload(self, ref):
        number = int(ref.split(":")[1], 16)
        return {
            "revision": revision(number),
            "web": f"{REGISTRY}/{WEB}@{digest(100 + number)}",
            # Releases two through four reuse the same image digest.
            "opencode": f"{REGISTRY}/{OPENCODE}@{digest(201 if number == 1 else 202)}",
        }

    def inventory(self):
        return {
            RELEASE: [
                self.release(1, f"promoted-{revision(1)}"),
                self.release(2, f"promoted-{revision(2)}"),
                self.release(3, f"promoted-{revision(3)}"),
                self.release(4, "stable"),
                self.release(5, created=self.recent),  # Newer but not promoted.
                self.release(6, "keep-manually"),
                self.release(7),  # Abandoned release outside the grace period.
            ],
            WEB: [self.image(number) for number in range(101, 108)] + [
                self.image(109, "keep-manually"), self.image(110, created=self.recent),
            ],
            OPENCODE: [
                self.image(201), self.image(202, "input-" + "f" * 64), self.image(203),
            ],
        }

    def test_keeps_three_promoted_releases_and_referenced_images(self):
        plan, referenced = plan_retention(self.inventory(), digest(4), self.now, self.payload)
        self.assertEqual([row[0] for row in plan[RELEASE]], [1, 7])
        self.assertEqual([row[0] for row in plan[WEB]], [101, 107])
        self.assertEqual([row[0] for row in plan[OPENCODE]], [201, 203])
        self.assertEqual(referenced[OPENCODE], {digest(202)})
        self.assertFalse(only_managed((), WEB))
        self.assertFalse(only_managed(("stable",), OPENCODE))

    def test_recent_fourth_promoted_and_its_exclusive_images_expire_immediately(self):
        inventory = self.inventory()
        inventory[RELEASE][:4] = [
            (version_id, digest_value, tags, self.now - timedelta(days=5 - version_id))
            for version_id, digest_value, tags, _ in inventory[RELEASE][:4]
        ]
        inventory[WEB][0] = self.image(101, f"ci-{revision(1)}-123-1", created=self.recent)
        inventory[OPENCODE][0] = self.image(201, created=self.recent)
        plan, referenced = plan_retention(inventory, digest(4), self.now, self.payload)
        self.assertEqual([row[0] for row in plan[RELEASE]], [1, 7])
        self.assertEqual([row[0] for row in plan[WEB]], [101, 107])
        self.assertEqual([row[0] for row in plan[OPENCODE]], [201, 203])
        self.assertIn(digest(105), referenced[WEB])  # Young candidate and its pair remain protected.

    def test_manual_rollback_tag_keeps_the_full_promoted_pair(self):
        inventory = self.inventory()
        inventory[RELEASE][0] = self.release(1, f"promoted-{revision(1)}", "hold-rollback")
        plan, referenced = plan_retention(inventory, digest(4), self.now, self.payload)
        self.assertNotIn(1, [row[0] for row in plan[RELEASE]])
        self.assertIn(digest(101), referenced[WEB])
        self.assertIn(digest(201), referenced[OPENCODE])

    def test_candidate_references_and_manual_image_tags_protect_superseded_images(self):
        inventory = self.inventory()
        inventory[WEB][0] = self.image(101, "hold-image")

        def candidate_shares_opencode(value):
            release = self.payload(value)
            if value == digest(5):
                release["opencode"] = f"{REGISTRY}/{OPENCODE}@{digest(201)}"
            return release

        plan, referenced = plan_retention(inventory, digest(4), self.now, candidate_shares_opencode)
        self.assertIn(1, [row[0] for row in plan[RELEASE]])
        self.assertNotIn(101, [row[0] for row in plan[WEB]])
        self.assertIn(digest(201), referenced[OPENCODE])
        self.assertNotIn(201, [row[0] for row in plan[OPENCODE]])

    def test_unknown_stable_or_missing_image_aborts_audit(self):
        inventory = self.inventory()
        with self.assertRaisesRegex(ValueError, "stable release pointer"):
            plan_retention(inventory, digest(5), self.now, self.payload)
        inventory[OPENCODE] = [row for row in inventory[OPENCODE] if row[0] != 202]
        with self.assertRaisesRegex(ValueError, "missing images"):
            plan_retention(inventory, digest(4), self.now, self.payload)

    def test_archive_marker_must_match_the_immutable_revision(self):
        inventory = self.inventory()
        inventory[RELEASE][0] = self.release(1, f"promoted-{revision(3)}")
        with self.assertRaisesRegex(ValueError, "Archive marker"):
            plan_retention(inventory, digest(4), self.now, self.payload)

    def test_completed_run_which_is_no_longer_stable_cannot_delete_anything(self):
        with patch.object(registry, "require_trusted_ref"), \
             patch.object(registry, "resolve", return_value=digest(4)), \
             patch.object(registry, "read_release", return_value=self.payload(digest(4))), \
             patch.object(registry, "versions") as versions, patch.object(registry, "github") as github, \
             patch("builtins.print"):
            self.assertIsNone(registry.cleanup(True, expected_revision=revision(3)))
            versions.assert_not_called()
            github.assert_not_called()

    def test_ref_is_rechecked_after_loading_version_metadata_and_before_delete(self):
        inventory = self.inventory()
        version_id, digest_value, tags, created = inventory[RELEASE][0]
        candidate = (version_id, digest_value, tuple(sorted(tags)), created)
        path = f"{registry.version_path(RELEASE)}/{candidate[0]}"
        metadata = {
            "id": candidate[0], "name": candidate[1], "created_at": candidate[3].isoformat(),
            "metadata": {"package_type": "container", "container": {"tags": list(candidate[2])}},
        }
        with patch.object(registry, "require_trusted_ref"), \
             patch.object(registry, "resolve", side_effect=[digest(4), digest(4), digest(5)]), \
             patch.object(registry, "versions", side_effect=inventory.__getitem__), \
             patch.object(registry, "plan_retention", return_value=(
                 {RELEASE: [candidate], WEB: [], OPENCODE: []}, {WEB: set(), OPENCODE: set()},
             )), patch.object(registry, "manifest_bytes", return_value={"mediaType": IMAGE_TYPE, "layers": []}), \
             patch.object(registry, "github", return_value=json.dumps(metadata)) as github, \
             patch.object(registry, "annotate_summary"):
            with self.assertRaisesRegex(ValueError, "Stable changed before a version deletion"):
                registry.cleanup(True)
            github.assert_called_once_with(path)


class ArchiveTest(unittest.TestCase):
    def test_validates_oci_config_and_detects_changed_manifest_bytes(self):
        config = {
            "architecture": "amd64",
            "os": "linux",
            "config": {
                "Labels": {"org.opencontainers.image.source": SOURCE, "org.opencontainers.image.revision": revision(12)},
            },
        }
        config_bytes = json.dumps(config).encode()
        config_digest = sha256(config_bytes)
        manifest = {
            "mediaType": IMAGE_TYPE,
            "config": {"digest": config_digest, "size": len(config_bytes)},
            "layers": [],
        }
        manifest_bytes = json.dumps(manifest).encode()
        manifest_digest = sha256(manifest_bytes)
        index_bytes = json.dumps({
            "manifests": [{"mediaType": IMAGE_TYPE, "digest": manifest_digest, "size": len(manifest_bytes)}],
        }).encode()
        self.assertEqual(PLATFORM, "linux/amd64")
        with TemporaryDirectory() as directory:
            path = Path(directory, "web.tar")

            def create_archive(raw_manifest):
                files = {
                    "index.json": index_bytes,
                    f"blobs/sha256/{manifest_digest[7:]}": raw_manifest,
                    f"blobs/sha256/{config_digest[7:]}": config_bytes,
                }
                with tarfile.open(path, "w") as archive:
                    for name, content in files.items():
                        info = tarfile.TarInfo(name)
                        info.size = len(content)
                        archive.addfile(info, io.BytesIO(content))

            create_archive(manifest_bytes)
            obj, image, inspected = inspect_archive(path)
            self.assertEqual((obj, image), (manifest_digest, config_digest))
            self.assertEqual(image_labels(inspected, revision(12)), revision(12))
            with self.assertRaisesRegex(ValueError, "another revision"):
                image_labels(inspected, revision(13))
            create_archive(manifest_bytes.replace(b"layers", b"config"))
            with self.assertRaisesRegex(ValueError, "blob mismatch"):
                inspect_archive(path)


class PublishTest(unittest.TestCase):
    def trusted_run(self, number=10):
        return {
            "GITHUB_REPOSITORY": registry.REPOSITORY,
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_SHA": revision(number),
            "GITHUB_RUN_ID": "82",
            "GITHUB_RUN_ATTEMPT": "2",
        }

    def test_superseded_head_never_writes_to_registry(self):
        args = SimpleNamespace(revision=revision(10))
        with patch.dict(os.environ, self.trusted_run()), patch.object(registry, "head", return_value=revision(11)), \
             patch.object(registry, "run_oras") as oras, patch.object(registry, "upload_image") as upload, \
             patch("builtins.print"):
            registry.publish(args)
            oras.assert_not_called()
            upload.assert_not_called()

    def test_changed_staged_digest_never_writes_to_registry(self):
        rev = revision(10)
        args = SimpleNamespace(revision=rev, web_stage=f"ci-{rev}-82-1", web_digest=digest(1))
        with patch.dict(os.environ, self.trusted_run()), patch.object(registry, "head", return_value=rev), \
             patch.object(registry, "resolve", return_value=digest(2)), \
             patch.object(registry, "run_oras") as oras, patch.object(registry, "upload_image") as upload:
            with self.assertRaisesRegex(ValueError, "differs from the image accepted"):
                registry.publish(args)
            oras.assert_not_called()
            upload.assert_not_called()

    def test_previous_attempt_of_same_run_can_promote_but_another_run_cannot(self):
        rev = revision(10)
        with patch.dict(os.environ, self.trusted_run()), patch.object(registry, "resolve", return_value=digest(1)) as resolve, \
             patch.object(registry, "remote_image_labels") as labels:
            with self.assertRaisesRegex(ValueError, "does not belong"):
                registry.verify_staged_web(rev, f"ci-{rev}-83-1", digest(1))
            resolve.assert_not_called()
            self.assertEqual(registry.verify_staged_web(rev, f"ci-{rev}-82-1", digest(1)), digest(1))
            labels.assert_called_once_with(WEB, digest(1), revision=rev)

    def test_stage_checks_revision_platform_digest_and_publishes_exact_tag(self):
        rev = revision(10)
        config = {
            "architecture": "amd64", "os": "linux",
            "config": {"Labels": {
                "org.opencontainers.image.source": SOURCE,
                "org.opencontainers.image.revision": rev,
            }},
        }
        with patch.dict(os.environ, self.trusted_run()), \
             patch.object(registry, "inspect_archive", return_value=(digest(2), digest(3), config)), \
             patch.object(registry, "output") as output, patch.object(registry, "upload_image") as upload:
            with self.assertRaisesRegex(ValueError, "differs from the image accepted"):
                registry.stage_web(rev, "web.tar", digest(1))
            upload.assert_not_called()
            registry.stage_web(rev, "web.tar", digest(2))
            stage = f"ci-{rev}-82-2"
            upload.assert_called_once_with("web.tar", WEB, stage, digest(2))
            output.assert_called_once_with("tag", stage)
            self.assertTrue(only_managed((f"sha-{rev}", stage), WEB))

    def test_pull_request_cannot_stage_even_with_a_matching_archive(self):
        env = self.trusted_run()
        env["GITHUB_EVENT_NAME"] = "pull_request"
        with patch.dict(os.environ, env), patch.object(registry, "upload_image") as upload:
            with self.assertRaisesRegex(ValueError, "trusted main push"):
                registry.stage_web(revision(10), "web.tar", digest(2))
            upload.assert_not_called()


class CacheRetentionTest(unittest.TestCase):
    def test_only_old_untagged_buildkit_manifests_are_deleted(self):
        old = datetime.now(timezone.utc) - timedelta(days=8)
        young = datetime.now(timezone.utc) - timedelta(days=1)
        active = (1, digest(1), ("web",), old)
        obsolete = (2, digest(2), (), old)
        pinned = (3, digest(3), ("keep",), old)
        recent = (4, digest(4), (), young)
        other_type = (5, digest(5), (), old)
        old_version = {
            "id": 2, "name": digest(2), "created_at": old.isoformat(),
            "metadata": {"package_type": "container", "container": {"tags": []}},
        }
        with patch.object(registry, "require_trusted_ref"), \
             patch.object(registry, "resolve", return_value=active[1]), \
             patch.object(registry, "versions", return_value=[active, obsolete, pinned, recent, other_type]), \
             patch.object(registry, "manifest_bytes", side_effect=[
                 {"mediaType": IMAGE_TYPE, "config": {"mediaType": registry.BUILDKIT_CACHE_TYPE},
                  "layers": [{"size": 40}]},
                 {"mediaType": IMAGE_TYPE, "config": {"mediaType": "application/json"}},
             ]), \
             patch.object(registry, "github", side_effect=[json.dumps(old_version), b""]) as github, \
             patch.object(registry, "annotate_summary"), patch("builtins.print"):
            registry.cleanup_build_cache(apply=True)
        path = f"{registry.version_path(registry.CACHE)}/2"
        self.assertEqual([call.args for call in github.call_args_list], [(path,), ("--method", "DELETE", path)])


if __name__ == "__main__":
    unittest.main()
