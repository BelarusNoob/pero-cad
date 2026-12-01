import base64
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from watch import (
    DEFERRED, MEDIA, ORIGIN, RELEASE_TYPE, REPOSITORY, PLATFORM, Registry, ReleaseError, Runtime,
    Watcher, atomic_json, fingerprint, hash_bytes, verify_acceptance,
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
        self.paused = False
        self.turns = {}
        self.enqueue_during_pull = None
        self.interrupt_after_claim = False

    def enqueue(self, project, status="queued"):
        if self.paused:
            return False
        self.turns[project] = status
        return True

    def images(self, target, pull=True):
        self.events.append(("images", target["revision"][0], pull))
        if self.enqueue_during_pull:
            project, self.enqueue_during_pull = self.enqueue_during_pull, None
            self.enqueue(project)

    def preflight(self):
        self.events.append(("preflight",))

    def gate(self, paused):
        self.events.append(("gate", paused))
        if not paused and self.fail_opening:
            raise ReleaseError("Could not reopen the admission gate.")
        self.paused = paused

    def active_turns(self):
        self.events.append(("active",))
        return sum(status in ("queued", "running") for status in self.turns.values())

    def gate_when_idle(self):
        self.events.append(("claim-idle",))
        if self.paused or any(status in ("queued", "running") for status in self.turns.values()):
            return False
        self.paused = True
        if self.interrupt_after_claim:
            raise KeyboardInterrupt
        return True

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
        (self.root / "verification").mkdir()
        self.pins = self.root / "verification/production-release-pins.json"
        for name, value in {"web": "PERO_OPENCODE_URL=http://opencode:4096", "go": "OPENCODE_GO_API_KEY=secret-1",
                            "opencode": "OPENCODE_SERVER_PASSWORD=secret-2"}.items():
            (self.root / "secrets" / (name + ".env")).write_text(value + "\n")
        self.registry, self.runtime = Stable(release("a")), FakeRuntime()

    def watcher(self):
        return Watcher(self.root, self.registry, self.runtime)

    def assert_production_window(self, *letters):
        digests = [release(letter)["manifestDigest"] for letter in letters]
        self.assertEqual(self.watcher().state["acceptedHistory"], digests)
        text = self.pins.read_text()
        self.assertEqual(json.loads(text), {"version": 1, "fingerprints": [
            hashlib.sha256(("pero-cad/production-retention/v1:" + digest).encode("ascii")).hexdigest()
            for digest in digests
        ]})
        self.assertNotIn("sha256:", text)
        self.assertNotIn("secret-", text)

    def test_legacy_production_history_bootstraps_only_accepted_and_previous(self):
        before = {**release("b"), "fingerprint": fingerprint(self.root, release("b")["opencodeInputs"])}
        atomic_json(self.root / "state/watch.json", {"schema": 1, "accepted": before,
                    "previous": release("a"), "latest": release("d")})
        self.registry.data = release("b")
        self.watcher().run()
        self.assertEqual(self.runtime.events, [])
        self.assert_production_window("b", "a")

    def test_retention_snapshot_is_withdrawn_before_pointer_read_and_during_failed_acceptance(self):
        self.watcher().run()
        original = self.registry.stable
        def read_stable(cached):
            self.assertFalse(self.pins.exists())
            return original(cached)
        self.registry.stable = read_stable
        attempted = self.runtime.accept
        def accept(*args):
            self.assertFalse(self.pins.exists())
            return attempted(*args)
        self.runtime.accept = accept
        self.runtime.fail_qa = True
        for failed in ("b", "c"):
            self.registry.data = release(failed)
            with self.assertRaisesRegex(ReleaseError, "Browser check failed"):
                self.watcher().run()
            self.assert_production_window("a")

    def test_acceptance_rotates_distinct_releases_and_retries_preserve_the_window(self):
        for current in ("a", "b", "c", "d"):
            self.registry.data = release(current)
            self.watcher().run()
        self.assert_production_window("d", "c", "b")
        self.watcher().run(force_retry=True)
        self.assert_production_window("d", "c", "b")
        self.registry.data = release("c")
        self.watcher().run()
        self.assert_production_window("c", "d", "b")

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
        self.assertEqual(self.runtime.events, [
            ("active",), ("images", "b", True), ("claim-idle",), ("drain",),
            ("install", "b"), ("preflight",), ("accept", "b", "mini"), ("gate", False),
        ])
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

    def test_new_reference_corpus_is_checked_on_the_same_release_digest(self):
        folder = self.root / "state/reference-suite"
        folder.mkdir()
        manifest = folder / "manifest.json"
        manifest.write_text('{"version":1,"cases":["first"]}')
        self.watcher().run()
        previous = self.watcher().state["accepted"]["referenceManifestSha256"]
        self.runtime.events.clear()
        manifest.write_text('{"version":1,"cases":["first","new-original"]}')
        self.watcher().run()
        self.assertIn(("accept", "a", "public"), self.runtime.events)
        self.assertNotEqual(self.watcher().state["accepted"]["referenceManifestSha256"], previous)
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [])

    def test_legacy_release_waits_until_a_new_image_to_accept_the_first_corpus(self):
        self.watcher().run()
        directory=self.root / "state/reference-suite"
        directory.mkdir()
        (directory / "manifest.json").write_text('{"version":1,"cases":["historical"]}')
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events, [])
        self.registry.data=release("b")
        self.watcher().run()
        self.assertIn(("accept", "b", "public"), self.runtime.events)

    def test_staging_the_next_corpus_does_not_redeploy_a_rejected_candidate(self):
        self.watcher().run()
        self.registry.data=release("b")
        self.runtime.fail_qa=True
        with self.assertRaises(ReleaseError):
            self.watcher().run()
        directory=self.root / "state/reference-suite"
        directory.mkdir()
        (directory / "manifest.json").write_text('{"version":1,"cases":["new-original"]}')
        self.runtime.events.clear()
        self.watcher().run()
        self.assertEqual(self.runtime.events,[])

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
            ("active",), ("images", "b", True), ("claim-idle",), ("drain",), ("gate", False),
        ])
        self.assertEqual(self.watcher().state["accepted"]["web"], release("a")["web"])

    def test_busy_projects_do_not_pause_admission_or_reject_the_release(self):
        self.watcher().run()
        self.registry.data = release("b")
        self.assertTrue(self.runtime.enqueue("project-one", "running"))
        self.assertTrue(self.runtime.enqueue("project-two", "queued"))
        self.runtime.events.clear()
        self.assertEqual(self.watcher().run(), DEFERRED)
        self.assertEqual(self.runtime.events, [("active",)])
        self.assertFalse(self.runtime.paused)
        self.assertTrue(self.runtime.enqueue("project-three"))
        self.runtime.turns["project-one"] = "ready"
        self.runtime.turns["project-two"] = "ready"
        self.assertEqual(self.watcher().run(), DEFERRED)
        state = self.watcher().state
        self.assertEqual(state["accepted"]["web"], release("a")["web"])
        self.assertNotIn("failed", state)
        self.assertNotIn("transaction", state)
        self.runtime.turns["project-three"] = "ready"
        self.watcher().run()
        self.assertIn(("install", "b"), self.runtime.events)
        self.assertFalse(self.runtime.paused)

    def test_turn_admitted_during_image_preparation_wins_the_race(self):
        self.watcher().run()
        self.registry.data = release("b")
        self.runtime.events.clear()
        self.runtime.enqueue_during_pull = "new-project"
        self.assertEqual(self.watcher().run(), DEFERRED)
        self.assertEqual(self.runtime.events, [("active",), ("images", "b", True), ("claim-idle",)])
        self.assertFalse(self.runtime.paused)
        self.assertEqual(self.runtime.turns["new-project"], "queued")
        state = self.watcher().state
        self.assertEqual(state["accepted"]["web"], release("a")["web"])
        self.assertNotIn("transaction", state)
        self.assertNotIn("failed", state)

    def test_interrupted_reservation_reopens_gate_and_can_retry_candidate(self):
        self.watcher().run()
        self.registry.data = release("b")
        self.runtime.interrupt_after_claim = True
        with self.assertRaises(KeyboardInterrupt):
            self.watcher().run()
        self.assertTrue(self.runtime.paused)
        self.assertEqual(self.watcher().state["transaction"]["phase"], "reserving")
        self.runtime.events.clear()
        self.runtime.interrupt_after_claim = False
        self.assertIn("Recovered", self.watcher().run())
        self.assertEqual(self.runtime.events, [("gate", False)])
        self.assertFalse(self.runtime.paused)
        self.assertNotIn("failed", self.watcher().state)
        self.watcher().run()
        self.assertEqual(self.watcher().state["accepted"]["web"], release("b")["web"])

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


class RuntimeGateTests(unittest.TestCase):
    def test_claim_checks_active_turns_after_trying_the_exclusive_row_lock(self):
        runtime = Runtime(Path("."), 30)
        runtime.pg = Mock(side_effect=["busy", "claimed", "missing"])
        self.assertFalse(runtime.gate_when_idle())
        self.assertTrue(runtime.gate_when_idle())
        with self.assertRaisesRegex(ReleaseError, "migration 008"):
            runtime.gate_when_idle()
        query, = runtime.pg.call_args.args
        order = ["BEGIN ISOLATION LEVEL READ COMMITTED", "FOR UPDATE SKIP LOCKED",
                 "\\gset", "\\if :gate_locked", "FROM web_turns", "\nCOMMIT;"]
        offsets = [query.index(fragment) for fragment in order]
        self.assertEqual(offsets, sorted(offsets))
        self.assertIn("status IN ('queued', 'running')", query)
        self.assertIn("to_regclass('public.cad_import_jobs')", query)
        self.assertIn("FROM cad_import_jobs WHERE status IN ('queued', 'running')", query)
        self.assertLess(query.index("FOR UPDATE SKIP LOCKED"), query.index("FROM cad_import_jobs"))
        self.assertLess(query.index("FROM cad_import_jobs"), query.index("UPDATE web_release_gate SET paused=true"))


class BrowserSummaryTests(unittest.TestCase):
    def report(self, mode="public", schema=1):
        usage = {"promptTokens": 4100, "completionTokens": 600, "reasoningTokens": 150, "cachedTokens": 0}

        def totals(calls):
            return {"calls": calls, "callsWithUsage": calls, **{key: value * calls for key, value in usage.items()}}

        def phase(number, width, shelves, leaves):
            proof = {"revision": {"id": f"revision-{number}", "number": number},
                    "artifacts": {"dimensions": [width, 720, 400], "leaves": leaves, "shelves": shelves},
                    "providerCalls": [{"providerId": "opencode-go", "modelId": "glm-5.3-flash", "stage": "planning",
                                       "status": "completed", "validation": "command-validated"}]}
            if schema >= 2:
                proof.update(elapsedToB3dMs=4800 if number == 1 else 350, tokenUsage=totals(2 - number),
                             downloadableB3d={"bytes": 2500, "sha256": f"{number:064x}"})
                proof["artifacts"]["b3d"] = dict(proof["downloadableB3d"])
                if number == 1:
                    proof["providerCalls"][0].update(stage="reference", operation="furniture_perceive_casework", durationMs=3500,
                                                     usage=dict(usage))
                else:
                    proof.update(providerCalls=[], execution="local-parameters")
            if schema == 3:
                proof["wallMs"] = proof["elapsedToB3dMs"]
                start = "2026-11-27T00:00:00.000Z" if number == 1 else "2026-11-27T00:01:00.000Z"
                waiting = 3500 if number == 1 else 0
                proof["timing"] = {"startedAt": start, "wallMs": proof["wallMs"], "glmWaitMs": waiting,
                                   "applicationMs": proof["wallMs"] - waiting}
                if number == 1:
                    proof["providerCalls"][0].update(id="actual", reasoningEffort="max", startedAt="2026-11-27T00:00:00.099Z",
                                                     finishedAt="2026-11-27T00:00:03.600Z")
            return proof

        report = {
            "schema": schema, "origin": "https://cad.peromebel.by", "status": "passed",
            "mode": mode, "releaseDigest": release("a")["web"].split("@")[1],
            "cases": [
                {"status": "passed", "editRequested": True, "expectedLeaves": count, "firstRevisionPreserved": True,
                 "modelId": "opencode-go/glm-5.3-flash", "create": phase(1, 600, 1, count), "edit": phase(2, 800, 2, count)}
                for count in ((2,) if mode == "mini" else (2, 3))
            ],
        }
        if schema >= 2:
            report["tokenUsage"] = totals(len(report["cases"]))
            for case in report["cases"]:
                case["tokenUsage"] = totals(1)
        return report

    def test_current_release_requires_schema_three_and_proven_max_receipts(self):
        old = self.report("mini", schema=2)
        verify_acceptance(old, release("a"), "mini")
        with self.assertRaisesRegex(ReleaseError, "schema 3"):
            verify_acceptance(old, release("a"), "mini", require_current=True)
        for effort in (None, "low", "high"):
            with self.subTest(effort=effort):
                summary = self.report("mini", schema=3)
                summary["cases"][0]["create"]["providerCalls"][0]["reasoningEffort"] = effort
                with self.assertRaisesRegex(ReleaseError, "effective max"):
                    verify_acceptance(summary, release("a"), "mini", require_current=True)
        summary = self.report("mini", schema=3)
        summary["cases"][0]["create"]["providerCalls"] = []
        with self.assertRaisesRegex(ReleaseError, "final validated"):
            verify_acceptance(summary, release("a"), "mini", require_current=True)

    def test_slow_max_synthetic_download_still_passes_and_local_edit_stays_under_five_seconds(self):
        summary = self.report("mini", schema=3)
        create, edit = (summary["cases"][0][phase] for phase in ("create", "edit"))
        create.update(elapsedToB3dMs=160_000, wallMs=160_000)
        create["timing"].update(wallMs=160_000, glmWaitMs=155_000, applicationMs=5000)
        create["providerCalls"][0].update(finishedAt="2026-11-27T00:02:35.100Z", durationMs=155_000)
        verify_acceptance(summary, release("a"), "mini", require_current=True)
        edit.update(elapsedToB3dMs=5001, wallMs=5001)
        edit["timing"].update(wallMs=5001, applicationMs=5001)
        with self.assertRaisesRegex(ReleaseError, "exceeded five"):
            verify_acceptance(summary, release("a"), "mini", require_current=True)

    def recovered_report(self, mode="public"):
        report = self.report(mode, schema=2)
        case = report["cases"][-1]
        phase = case["create"]
        completed = phase["providerCalls"][0]
        completed.update(id="retry", startedAt="2026-11-27T01:14:14.948Z", finishedAt="2026-11-27T01:14:18.175Z",
                         durationMs=3224, usage=dict(promptTokens=751, completionTokens=379, reasoningTokens=325, cachedTokens=0))
        phase["providerCalls"].insert(0, dict(id="initial", providerId=completed["providerId"], modelId=completed["modelId"],
                                            stage="reference", status="failed", errorCode="MODEL_INVALID", durationMs=3056,
                                            startedAt="2026-11-27T01:14:11.886Z", finishedAt="2026-11-27T01:14:14.944Z",
                                            usage=dict(promptTokens=454, completionTokens=321, reasoningTokens=225, cachedTokens=0)))
        phase["elapsedToB3dMs"] = 8577
        phase["tokenUsage"] = dict(calls=2, callsWithUsage=2, promptTokens=1205, completionTokens=700, reasoningTokens=550, cachedTokens=0)
        case["tokenUsage"] = dict(phase["tokenUsage"])
        report["tokenUsage"] = {key: sum(c["tokenUsage"][key] for c in report["cases"]) for key in phase["tokenUsage"]}
        return report

    def test_expected_glm_cases_pass_full_and_mini(self):
        for mode in ("public", "mini"):
            verify_acceptance(self.report(mode), release("a"), mode)
            verify_acceptance(self.report(mode, schema=2), release("a"), mode)
        with self.assertRaisesRegex(ReleaseError, "expected release"):
            verify_acceptance(self.report(), release("b"), "public")

    def test_controls_accept_reports_without_png_and_ignore_historical_png_metadata(self):
        for mode in ("public", "mini"):
            with self.subTest(mode=mode):
                report = self.report(mode, schema=2)
                self.assertTrue(all("png" not in case for case in report["cases"]))
                verify_acceptance(report, release("a"), mode)
                for case in report["cases"]:
                    case["png"] = {"bytes": 0}
                verify_acceptance(report, release("a"), mode)

    def test_fast_create_requires_named_reference_and_real_measured_usage(self):
        for key, bad in (("operation", "other"), ("stage", "planning"), ("validation", "response-completed")):
            with self.subTest(key=key):
                report = self.report("mini", schema=2)
                report["cases"][0]["create"]["providerCalls"][0][key] = bad
                with self.assertRaisesRegex(ReleaseError, "validated furniture perception"):
                    verify_acceptance(report, release("a"), "mini")
        for key, bad in (("durationMs", "1"), ("usage", {"promptTokens": 19, "completionTokens": 0})):
            report = self.report("mini", schema=2)
            report["cases"][0]["create"]["providerCalls"][0][key] = bad
            with self.assertRaisesRegex(ReleaseError, "provider duration or tokens"):
                verify_acceptance(report, release("a"), "mini")

    def test_fast_create_accepts_one_accounted_invalid_reference_attempt_before_a_valid_result(self):
        for mode in ("public", "mini"):
            with self.subTest(mode=mode):
                verify_acceptance(self.recovered_report(mode), release("a"), mode)

    def test_fast_create_rejects_ineligible_recovery_and_third_calls(self):
        for key, value in (("errorCode", "PROVIDER_AUTH"), ("errorCode", "PROVIDER_RATE_LIMIT"),
                           ("errorCode", "PROVIDER_TIMEOUT"), ("errorCode", "PROVIDER_ERROR"),
                           ("stage", "planning"), ("operation", "plan_furniture"), ("status", "completed"),
                           ("validation", "response-completed"), ("modelId", "other"), ("providerId", "opencode")):
            with self.subTest(key=key, value=value):
                report = self.recovered_report()
                report["cases"][-1]["create"]["providerCalls"][0][key] = value
                with self.assertRaisesRegex(ReleaseError, "MODEL_INVALID reference attempt|exact OpenCode Go"):
                    verify_acceptance(report, release("a"), "public")
        for pattern in ("extra", "reversed", "two-validated"):
            report = self.recovered_report()
            calls = report["cases"][-1]["create"]["providerCalls"]
            if pattern == "extra":
                calls.insert(0, dict(calls[0]))
            elif pattern == "reversed":
                calls.reverse()
            else:
                calls[0] = dict(calls[1])
            with self.assertRaisesRegex(ReleaseError, "final validated furniture perception|MODEL_INVALID reference attempt"):
                verify_acceptance(report, release("a"), "public")

    def test_fast_create_recovery_preserves_accounting_and_the_combined_provider_time(self):
        for key, value, message in (("usage", None, "duration or tokens"), ("usage", {"promptTokens": 454}, "duration or tokens"),
                                    ("durationMs", None, "duration or tokens"), ("id", "retry", "recovery sequence"),
                                    ("startedAt", "", "recovery sequence"), ("finishedAt", "2026-11-27T01:14:15Z", "recovery sequence")):
            with self.subTest(key=key, value=value):
                report = self.recovered_report("mini")
                report["cases"][0]["create"]["providerCalls"][0][key] = value
                with self.assertRaisesRegex(ReleaseError, message):
                    verify_acceptance(report, release("a"), "mini")
        report = self.recovered_report("mini")
        report["cases"][0]["create"]["elapsedToB3dMs"] = 5000
        with self.assertRaisesRegex(ReleaseError, "timed published B3D download"):
            verify_acceptance(report, release("a"), "mini")
        report = self.recovered_report("mini")
        report["cases"][0]["create"]["tokenUsage"]["completionTokens"] = 379
        with self.assertRaisesRegex(ReleaseError, "token totals differ"):
            verify_acceptance(report, release("a"), "mini")

    def test_fast_edit_requires_zero_calls_and_an_explicit_local_method(self):
        report = self.report(schema=2)
        case = report["cases"][1]
        case["edit"]["execution"] = "remote"
        with self.assertRaisesRegex(ReleaseError, "local parameter change"):
            verify_acceptance(report, release("a"), "public")
        case["edit"]["execution"] = "local-parameters"
        case["edit"]["providerCalls"] = case["create"]["providerCalls"]
        with self.assertRaisesRegex(ReleaseError, "zero model calls"):
            verify_acceptance(report, release("a"), "public")

    def test_fast_measured_report_totals_and_download_matches_native_artifact(self):
        report = self.report("mini", schema=2)
        report["tokenUsage"]["promptTokens"] += 1
        with self.assertRaisesRegex(ReleaseError, "token totals differ"):
            verify_acceptance(report, release("a"), "mini")
        report = self.report("mini", schema=2)
        report["cases"][0]["edit"]["downloadableB3d"]["sha256"] = "f" * 64
        with self.assertRaisesRegex(ReleaseError, "timed published B3D download"):
            verify_acceptance(report, release("a"), "mini")
        report = self.report("mini", schema=2)
        report["cases"][0]["create"]["elapsedToB3dMs"] = 200
        with self.assertRaisesRegex(ReleaseError, "timed published B3D download"):
            verify_acceptance(report, release("a"), "mini")

    def test_full_rejects_duplicate_images_and_extra_cases(self):
        report = self.report()
        report["cases"][1]["expectedLeaves"] = 2
        with self.assertRaisesRegex(ReleaseError, "required source images"):
            verify_acceptance(report, release("a"), "public")
        report = self.report()
        report["cases"].append({"status": "passed", "modelId": "opencode/optional"})
        with self.assertRaisesRegex(ReleaseError, "required source images"):
            verify_acceptance(report, release("a"), "public")

    def test_every_phase_requires_exact_model_and_validated_cad(self):
        for mode in ("public", "mini"):
            for phase in ("create", "edit"):
                with self.subTest(mode=mode, phase=phase):
                    report = self.report(mode)
                    calls = report["cases"][0][phase]["providerCalls"]
                    calls.append({**calls[0], "modelId": "glm-other", "status": "failed"})
                    with self.assertRaisesRegex(ReleaseError, f"{phase}.*receipts"):
                        verify_acceptance(report, release("a"), mode)
                    report["cases"][0][phase]["providerCalls"] = []
                    with self.assertRaisesRegex(ReleaseError, f"{phase}.*receipts"):
                        verify_acceptance(report, release("a"), mode)

    def test_case_requires_both_changes_and_preserved_original(self):
        report = self.report()
        case = report["cases"][1]
        case["modelId"] = "opencode-go/alternate"
        with self.assertRaisesRegex(ReleaseError, "cabinet case"):
            verify_acceptance(report, release("a"), "public")
        case["modelId"] = "opencode-go/glm-5.3-flash"
        edit = case.pop("edit")
        with self.assertRaisesRegex(ReleaseError, "Missing browser QA edit"):
            verify_acceptance(report, release("a"), "public")
        case["edit"] = edit
        edit["artifacts"]["shelves"] = 1
        with self.assertRaisesRegex(ReleaseError, "requested width, leaves and shelves"):
            verify_acceptance(report, release("a"), "public")
        edit["artifacts"]["shelves"] = 2
        case["firstRevisionPreserved"] = False
        with self.assertRaisesRegex(ReleaseError, "preserve the original"):
            verify_acceptance(report, release("a"), "public")


if __name__ == "__main__":
    unittest.main()
