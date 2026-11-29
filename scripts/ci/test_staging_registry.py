import argparse
import os
import unittest
from unittest.mock import patch

import registry


REVISION = "a" * 40
DIGEST = "sha256:" + "b" * 64
INPUTS = "sha256:" + "c" * 64
RELEASE = "sha256:" + "d" * 64
WEB = "pero-cad-staging-web"
OPENCODE = "pero-cad-staging-opencode"
PACKAGE = "pero-cad-staging-release"


class StagingPublicationTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, {
            "GITHUB_REPOSITORY": registry.REPOSITORY,
            "GITHUB_REF": "refs/heads/staging",
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_SHA": REVISION,
        }).start()
        self.args = argparse.Namespace(channel="staging", revision=REVISION, web_stage="ci-stage",
                                       web_digest=DIGEST, opencode_archive=None,
                                       opencode_digest=DIGEST, opencode_inputs=INPUTS)

    def test_staging_reads_its_own_head(self):
        with patch.object(registry, "github", return_value='{"object":{"sha":"' + REVISION + '"}}') as github:
            self.assertEqual(registry.head("staging"), REVISION)
        github.assert_called_once_with(f"repos/{registry.REPOSITORY}/git/ref/heads/staging")

    def test_rejects_cross_channel_and_pull_request_writes(self):
        with self.assertRaisesRegex(ValueError, "main"):
            registry.require_release_run(REVISION)
        with patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main"}):
            with self.assertRaisesRegex(ValueError, "staging"):
                registry.require_release_run(REVISION, "staging")
        with patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request"}):
            with self.assertRaisesRegex(ValueError, "push"):
                registry.require_release_run(REVISION, "staging")

    def test_staging_pointer_requires_current_head_and_staging_packages(self):
        data = {
            "schemaVersion": 1, "revision": REVISION, "platform": registry.PLATFORM,
            "web": registry.registry_ref(WEB, DIGEST),
            "opencode": registry.registry_ref(OPENCODE, DIGEST), "opencodeInputs": INPUTS,
        }

        def resolve(package, tag, optional=False):
            if package == PACKAGE:
                return None if tag == "staging" else RELEASE
            self.assertIn(package, (WEB, OPENCODE))
            return DIGEST

        with patch.object(registry, "head", return_value=REVISION) as head, \
             patch.object(registry, "verify_staged_web", return_value=DIGEST), \
             patch.object(registry, "sidecar_inputs", return_value=INPUTS), \
             patch.object(registry, "remote_image_labels") as labels, \
             patch.object(registry, "tag_immutable") as tag, \
             patch.object(registry, "resolve", side_effect=resolve), \
             patch.object(registry, "read_release", return_value=data), \
             patch.object(registry, "annotate_summary"), \
             patch.object(registry, "run_oras") as oras:
            registry.publish(self.args)
            self.assertEqual(head.call_count, 2)
            labels.assert_called_once_with(OPENCODE, DIGEST, inputs=INPUTS)
            self.assertEqual({call.args[0] for call in tag.call_args_list}, {WEB, OPENCODE})
            oras.assert_called_once_with("tag", registry.registry_ref(PACKAGE, RELEASE), "staging")
            head.side_effect = (REVISION, "f" * 40)
            oras.reset_mock()
            registry.publish(self.args)
            oras.assert_not_called()
