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
    def test_superseded_head_never_writes_to_registry(self):
        args = SimpleNamespace(revision=revision(10))
        env = {
            "GITHUB_REPOSITORY": registry.REPOSITORY,
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": revision(10),
        }
        with patch.dict(os.environ, env), patch.object(registry, "head", return_value=revision(11)), \
             patch.object(registry, "run_oras") as oras, patch.object(registry, "upload_image") as upload, \
             patch("builtins.print"):
            registry.publish(args)
            oras.assert_not_called()
            upload.assert_not_called()

    def test_unverified_archive_never_writes_to_registry(self):
        args = SimpleNamespace(revision=revision(10), web_archive="web.tar", web_digest=digest(1))
        env = {
            "GITHUB_REPOSITORY": registry.REPOSITORY,
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": revision(10),
        }
        config = {
            "architecture": "amd64", "os": "linux",
            "config": {"Labels": {
                "org.opencontainers.image.source": SOURCE,
                "org.opencontainers.image.revision": args.revision,
            }},
        }
        with patch.dict(os.environ, env), patch.object(registry, "head", return_value=args.revision), \
             patch.object(registry, "inspect_archive", return_value=(digest(2), digest(3), config)), \
             patch.object(registry, "run_oras") as oras, patch.object(registry, "upload_image") as upload:
            with self.assertRaisesRegex(ValueError, "differs from the image accepted"):
                registry.publish(args)
            oras.assert_not_called()
            upload.assert_not_called()


if __name__ == "__main__":
    unittest.main()
