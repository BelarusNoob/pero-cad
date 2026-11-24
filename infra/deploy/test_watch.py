import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from watch import (
    MEDIA, ORIGIN, RELEASE_TYPE, REPOSITORY, PLATFORM, Registry, ReleaseError,
    Watcher, atomic_json, hash_bytes, verify_acceptance,
)


def payload(letter):
    def ref(name, value):
        return f"ghcr.io/belarusnoob/pero-cad-{name}@sha256:" + value * 64
    return {"schemaVersion": 1, "platform": PLATFORM, "revision": letter * 40,
            "web": ref("web", letter), "opencode": ref("opencode", "d"),
            "opencodeInputs": "sha256:" + "e" * 64}


def release(letter):
    return {"manifestDigest": "sha256:" + letter * 64, **payload(letter)}


def artifact(value=None):
    blob = json.dumps(value if value is not None else payload("a")).encode()
    descriptor = {"mediaType": "application/json", "digest": hash_bytes(blob), "size": len(blob),
                  "annotations": {"org.opencontainers.image.title": "release.json"}}
    body = json.dumps({"schemaVersion": 2, "mediaType": MEDIA, "artifactType": RELEASE_TYPE, "layers": [descriptor]}).encode()
    return body, blob


class Responses:
    def __init__(self, replies):
        self.replies = iter(replies)
        self.requests = []

    def __call__(self, url, headers, limit):
        self.requests.append((url, headers.copy(), limit))
        return next(self.replies)


class RegistryTests(unittest.TestCase):
    def test_ghcr_credentials_and_redirected_blob(self):
        raw, blob = artifact()
        authorization = {
            "www-authenticate": f'Bearer realm="{ORIGIN}/token",service="ghcr.io",scope="repository:{REPOSITORY}:pull"',
        }
        server = Responses([
            (401, authorization, b""),
            (200, {}, b'{"token":"registry-scope-token"}'),
            (200, {"docker-content-digest": hash_bytes(raw)}, raw),
            (307, {"location": "https://package-storage.example/immutable-blob?signature=opaque"}, b""),
            (200, {}, blob),
        ])
        with TemporaryDirectory() as directory:
            config = Path(directory) / "config.json"
            config.write_text(json.dumps({"auths": {"ghcr.io": {"auth": base64.b64encode(b"user:key").decode()}}}))
            result = Registry(config, server).stable()
        self.assertEqual(result, {"manifestDigest": hash_bytes(raw), **payload("a")})
        self.assertEqual(server.requests[1][1]["Authorization"].split()[0], "Basic")
        self.assertEqual(server.requests[2][1]["Authorization"], "Bearer registry-scope-token")
        self.assertEqual(server.requests[3][1]["Authorization"], "Bearer registry-scope-token")
        self.assertNotIn("Authorization", server.requests[4][1])

    def test_never_follows_a_foreign_login_challenge_or_a_manifest_redirect(self):
        for reply in [
            (401, {"www-authenticate": 'Bearer realm="https://bad.example/token",service="ghcr.io"'}, b""),
            (307, {"location": "https://bad.example/manifest"}, b""),
        ]:
            fake = Responses([reply])
            with self.assertRaises(ReleaseError):
                Registry(Path("not-read"), fake).stable()
            self.assertEqual(len(fake.requests), 1)

    def test_rejects_mismatched_digests_and_foreign_image_refs(self):
        raw, blob = artifact()
        fake = Responses([(200, {"docker-content-digest": hash_bytes(blob)}, raw)])
        with self.assertRaisesRegex(ReleaseError, "manifest digest"):
            Registry(Path("not-read"), fake).stable()
        fake = Responses([(200, {"docker-content-digest": hash_bytes(raw)}, raw),
                          (200, {}, b"x" * len(blob))])
        with self.assertRaisesRegex(ReleaseError, "blob failed"):
            Registry(Path("not-read"), fake).stable()
        value = payload("a")
        value["web"] = value["web"].replace("ghcr.io", "not-the-registry.invalid")
        raw, blob = artifact(value)
        fake = Responses([(200, {"docker-content-digest": hash_bytes(raw)}, raw), (200, {}, blob)])
        with self.assertRaisesRegex(ReleaseError, "outside the release contract"):
            Registry(Path("not-read"), fake).stable()

    def test_verified_pointer_reuses_the_blob(self):
        raw, _ = artifact()
        cache = {"manifestDigest": hash_bytes(raw), **payload("a")}
        fake = Responses([(200, {"docker-content-digest": hash_bytes(raw)}, raw)])
        self.assertEqual(Registry(Path("not-read"), fake).stable(cache), cache)
        self.assertEqual(len(fake.requests), 1)


class Stable:
    def __init__(self, data):
        self.data = data

    def stable(self, cached):
        return self.data


class FakeRuntime:
    def __init__(self):
        self.events = []
        self.fail_qa = False
        self.fail_opening = False
        self.fail_drain = False

    def images(self, target, pull=True):
        self.events.append(("images", target["revision"][0], pull))

    def preflight(self):
        self.events.append(("preflight",))

    def gate(self, paused):
        self.events.append(("gate", paused))
        if not paused and self.fail_opening:
            raise ReleaseError("Could not reopen the admission gate.")

    def drain(self):
        self.events.append(("drain",))
        if self.fail_drain:
            raise ReleaseError("Working turns did not drain.")

    def install(self, target):
        self.events.append(("install", target["revision"][0]))

    def accept(self, target, mode, output):
        self.events.append(("accept", target["revision"][0], mode))
        if self.fail_qa:
            raise ReleaseError("Browser check failed.")

    def stop_first_candidate(self, target):
        self.events.append(("stop", target["revision"][0]))

    def stop_qa(self, report):
        self.events.append(("stop-qa",))


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        (self.root / "state").mkdir()
        (self.root / "secrets").mkdir()
        for name, value in {"web": "PERO_OPENCODE_URL=http://opencode:4096", "go": "OPENCODE_GO_API_KEY=secret-1",
                            "opencode": "OPENCODE_SERVER_PASSWORD=secret-2"}.items():
            (self.root / "secrets" / (name + ".env")).write_text(value + "\n")
        self.registry, self.runtime = Stable(release("a")), FakeRuntime()

    def watcher(self):
        return Watcher(self.root, self.registry, self.runtime)

    def test_full_then_mini_and_wait_before_install(self):
        self.watcher().run()
        self.assertEqual(self.runtime.events, [
            ("images", "a", True), ("gate", True), ("drain",), ("install", "a"), ("preflight",),
            ("accept", "a", "public"), ("gate", False),
        ])
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [])
        self.registry.data = release("b")
        self.watcher().run()
        self.assertIn(("accept", "b", "mini"), self.runtime.events)
        saved = self.watcher().state
        self.assertEqual(saved["accepted"]["web"], release("b")["web"])
        self.assertEqual(saved["previous"]["web"], release("a")["web"])
        self.assertNotIn("secret-", (self.root / "state/watch.json").read_text())

    def test_failure_rolls_back_and_is_not_retried_by_timer(self):
        self.watcher().run()
        self.registry.data = release("b")
        self.runtime.events.clear()
        self.runtime.fail_qa = True
        with self.assertRaisesRegex(ReleaseError, "Browser check failed"):
            self.watcher().run()
        self.assertEqual(self.runtime.events[-6:], [
            ("gate", True), ("stop-qa",), ("drain",), ("images", "a", False), ("install", "a"), ("gate", False),
        ])
        self.assertEqual(self.watcher().state["accepted"]["web"], release("a")["web"])
        self.assertNotIn("transaction", self.watcher().state)
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [])
        self.runtime.fail_qa = False
        self.watcher().run(force_retry=True)
        self.assertIn(("accept", "b", "mini"), self.runtime.events)

    def test_first_failure_stops_only_the_candidate(self):
        self.runtime.fail_qa = True
        with self.assertRaises(ReleaseError):
            self.watcher().run()
        self.assertIn(("stop", "a"), self.runtime.events)
        self.assertEqual(self.runtime.events[-1], ("gate", False))
        self.assertNotIn("accepted", self.watcher().state)

    def test_turns_that_do_not_drain_leave_workers_running_and_reopen_gate(self):
        self.watcher().run()
        self.registry.data = release("b")
        self.runtime.events.clear()
        self.runtime.fail_drain = True
        with self.assertRaisesRegex(ReleaseError, "did not drain"):
            self.watcher().run()
        self.assertEqual(self.runtime.events, [
            ("images", "b", True), ("gate", True), ("drain",), ("gate", False),
        ])
        self.assertEqual(self.watcher().state["accepted"]["web"], release("a")["web"])

    def test_recover_opening_after_qa_without_repeating_or_rolling_back(self):
        self.runtime.fail_opening = True
        with self.assertRaisesRegex(ReleaseError, "reopen"):
            self.watcher().run()
        self.assertEqual(self.watcher().state["accepted"]["revision"], release("a")["revision"])
        self.assertEqual(self.watcher().state["transaction"]["phase"], "opening")
        self.runtime.fail_opening = False
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [("gate", False)])
        self.assertNotIn("transaction", self.watcher().state)

    def test_recover_crash_before_test_success(self):
        self.watcher().run()
        state = self.watcher().state
        state["transaction"] = dict(release=release("b"), fingerprint="opaque", mode="mini",
                                    phase="testing", report="/fake/result.json")
        atomic_json(self.root / "state/watch.json", state)
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [
            ("gate", True), ("stop-qa",), ("drain",), ("images", "a", False), ("install", "a"), ("gate", False),
        ])
        self.assertEqual(self.watcher().state["failed"]["manifestDigest"], release("b")["manifestDigest"])

    def test_config_change_requires_full_and_a_failed_config_does_not_spin(self):
        self.watcher().run()
        self.runtime.events.clear()
        (self.root / "secrets/go.env").write_text("OPENCODE_GO_API_KEY=different\n")
        self.runtime.fail_qa = True
        with self.assertRaises(ReleaseError):
            self.watcher().run()
        self.assertIn(("accept", "a", "public"), self.runtime.events)
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [])
        self.runtime.fail_qa = False
        (self.root / "secrets/web.env").write_text("PERO_OPENCODE_URL=http://new-native:4096\n")
        self.watcher().run()
        self.assertIn(("accept", "a", "public"), self.runtime.events)


class BrowserSummaryTests(unittest.TestCase):
    def test_full_requires_valid_free_case_after_only_explicit_upstream_failures(self):
        report = {
            "schema": 1, "origin": "https://cad.peromebel.by", "status": "passed",
            "mode": "public", "releaseDigest": release("a")["web"].split("@")[1],
            "cases": [
                {"status": "passed", "editRequested": True, "expectedLeaves": 2, "modelId": "opencode-go/glm"},
                {"status": "passed", "editRequested": True, "expectedLeaves": 3, "modelId": "opencode-go/glm"},
                {"status": "unavailable", "editRequested": False, "modelId": "opencode/first",
                 "providerErrorCode": "PROVIDER_RATE_LIMIT"},
                {"status": "passed", "editRequested": False, "modelId": "opencode/second"},
            ],
        }
        verify_acceptance(report, release("a"), "public")
        report["cases"][2]["providerErrorCode"] = "MODEL_INVALID"
        with self.assertRaisesRegex(ReleaseError, "free vision"):
            verify_acceptance(report, release("a"), "public")
        with self.assertRaisesRegex(ReleaseError, "expected release"):
            verify_acceptance(report, release("b"), "public")


if __name__ == "__main__":
    unittest.main()
