import hashlib
import json
import unittest
from copy import deepcopy

from watch import ReleaseError, reference_inventory, verify_reference_suite


def identity(number):
    return f"00000000-0000-4000-8000-{number:012x}"


def sha(number):
    return f"{number:064x}"


def corpus():
    fixtures, recorded, inspected = [], [], []
    digest = "sha256:" + sha(610)
    for ordinal in range(13):
        n = ordinal * 20 + 1
        key = f"furniture-{ordinal}"
        files = [{"path": f"source-{ordinal}-{i}.png", "name": f"Вид {i}.png", "sha256": sha(n + i)} for i in range(2)]
        attachments = [{"id": identity(n + i), "name": f["name"], "sha256": f["sha256"]} for i, f in enumerate(files)]
        first_turn = identity(n + 2)
        card = {"id": identity(n + 3), "version": 2, "groupsSha256": sha(n + 3)}
        confirmed = {**card, "sourceAttachmentIds": [a["id"] for a in attachments]}
        fixture = {"key": key, "files": files, "prompt": "Размер, материал и схема", "expected": {"rules": [{"label": "Shape"}]}}
        if ordinal == 0:
            fixture.update(frozenProjection="mask.json", frozenProjectionSha256=sha(n + 6), maxBuildMs=55_000)
        if ordinal == 2:
            fixture.update(visibleProof="visible.json", visibleProofSha256=sha(n + 6))
        if ordinal == 1:
            fixture["edits"] = [{"text": "Еще одна полка", "local": True}]
        measured = {"size": [600, 720, 400], "checks": [{"label": "Shape", "parts": 8}]}
        capture = {"revisionId": identity(n + 4), "number": 1, "b3dSha256": sha(n + 4), "glbSha256": sha(n + 5),
                   "sceneSha256": sha(n + 6), "parts": 8, "khronosErrors": 0, "approvedSha256": sha(n + 7)}
        physical = {**capture, "measured": measured, "nativeVerified": True, "glbVerified": True}
        if ordinal == 0:
            physical["photo"] = {"pass": True, "silhouetteIoU": .98, "boundaryFraction": .007,
                                 "sourceSha256": attachments[1]["sha256"], "fixtureSha256": fixture["frozenProjectionSha256"]}
        if ordinal == 2:
            physical["visible"] = {"pass": True, "kind": "partition", "maxVertical": .003, "maxHorizontal": .008,
                                   "sourceSha256": attachments[1]["sha256"], "fixtureSha256": fixture["visibleProofSha256"],
                                   "b3dSha256": capture["b3dSha256"], "glbSha256": capture["glbSha256"]}
        turns = [
            {"turnId": first_turn, "action": "message", "status": "clarify", "ms": 50_000, "submissions": 1,
             "sourceAttachments": deepcopy(attachments), "pendingCard": card,
             "calls": [{"providerId": "opencode-go", "model": "glm-5.3-flash", "status": "completed",
                        "operation": "furniture_perceive_photo_dimensions"}]},
            {"turnId": identity(n + 5), "action": "button", "button": "Да, построить", "status": "ready", "ms": 500, "submissions": 1,
             "sourceAttachments": deepcopy(attachments), "confirmation": confirmed, "calls": [], "preservedRevisions": [],
             "revisionId": capture["revisionId"], "number": 1, "sha256": capture["b3dSha256"], "capture": deepcopy(capture)},
        ]
        captures = [physical]
        if ordinal == 1:
            edit = {"revisionId": identity(n + 8), "number": 2, "b3dSha256": sha(n + 8), "glbSha256": sha(n + 9),
                    "sceneSha256": sha(n + 10), "parts": 9, "khronosErrors": 0}
            history = {k: capture[k] for k in ("revisionId", "number", "b3dSha256", "glbSha256", "sceneSha256")}
            scope = {"altered": 0, "added": 1, "preserved": 8}
            checks = {"checks": [{"label": "Added shelf", "parts": 1}]}
            turns.append({"turnId": identity(n + 11), "action": "message", "status": "ready", "ms": 400, "submissions": 1,
                          "sourceAttachments": deepcopy(attachments), "calls": [], "revisionId": edit["revisionId"], "number": 2,
                          "sha256": edit["b3dSha256"], "capture": deepcopy(edit), "preservedRevisions": [history],
                          "scope": deepcopy(scope), "edit": deepcopy(checks)})
            captures.append({**edit, "nativeVerified": True, "glbVerified": True, "scope": scope, "edit": checks})
        recorded.append({"key": key, "projectId": identity(n + 12), "status": "passed", "sourceTurnId": first_turn,
                         "sourceHashes": [a["sha256"] for a in attachments], "sourceAttachments": attachments,
                         "requestsToVerified": 2, "activeMs": 50_500, "turns": turns, "measured": deepcopy(measured),
                         "artifacts": {"b3d": {"sha256": capture["b3dSha256"], "parts": 8},
                                       "glb": {"sha256": capture["glbSha256"], "parts": 8, "standardErrors": 0}}})
        inspected.append({"key": key, "pass": True, "errors": [], "captures": captures})
        fixtures.append(fixture)
    manifest = json.dumps({"version": 1, "cases": fixtures}).encode()
    manifest_sha = hashlib.sha256(manifest).hexdigest()
    return {"releaseDigest": digest, "references": {"manifestSha256": manifest_sha, "cases": recorded}}, manifest, {
        "pass": True, "digest": digest, "manifestSha256": manifest_sha, "results": inspected, "errors": [],
    }


class ReferenceReleaseGateTests(unittest.TestCase):
    def test_past_requests_and_original_attachment_order_survive_corpus_updates(self):
        _, original, _ = corpus()
        previous = reference_inventory(original, {})
        new = json.loads(original)
        new["cases"][0]["files"].append({"sha256": sha(900)})
        self.assertEqual(len(reference_inventory(json.dumps(new).encode(), previous)), 13)
        new["cases"][0]["files"].reverse()
        with self.assertRaisesRegex(ReleaseError, "original attachment"):
            reference_inventory(json.dumps(new).encode(), previous)
        new = json.loads(original)
        new["cases"][0]["prompt"] = "New prompt with more dimensions"
        with self.assertRaisesRegex(ReleaseError, "rewritten"):
            reference_inventory(json.dumps(new).encode(), previous)
        new["cases"].pop(0)
        with self.assertRaisesRegex(ReleaseError, "missing"):
            reference_inventory(json.dumps(new).encode(), previous)

    def test_complete_thirteen_case_corpus_with_exact_edits_and_approved_card(self):
        verify_reference_suite(*corpus())

    def test_rejects_incomplete_browser_and_independent_results(self):
        summary, manifest, geometry = corpus()
        summary["references"]["cases"].pop()
        with self.assertRaisesRegex(ReleaseError, "complete configured"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        geometry["results"].pop()
        with self.assertRaisesRegex(ReleaseError, "Independent CAD verification"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        geometry["results"][1]["captures"].pop()
        with self.assertRaisesRegex(ReleaseError, "native and GLB readback"):
            verify_reference_suite(summary, manifest, geometry)

    def test_rejects_changed_artifact_or_omitted_khronos_validation(self):
        for field, value in (("glbSha256", sha(9001)), ("sceneSha256", sha(9002)), ("khronosErrors", 1), ("nativeVerified", False)):
            with self.subTest(field=field):
                summary, manifest, geometry = corpus()
                geometry["results"][1]["captures"][1][field] = value
                with self.assertRaisesRegex(ReleaseError, "published revision bytes"):
                    verify_reference_suite(summary, manifest, geometry)

    def test_rejects_source_order_reused_identity_and_changed_approved_card(self):
        summary, manifest, geometry = corpus()
        summary["references"]["cases"][0]["turns"][1]["sourceAttachments"].reverse()
        with self.assertRaisesRegex(ReleaseError, "per-turn source"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        summary["references"]["cases"][0]["sourceAttachments"][1]["id"] = summary["references"]["cases"][0]["sourceAttachments"][0]["id"]
        with self.assertRaisesRegex(ReleaseError, "owner-project verification"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        summary["references"]["cases"][0]["turns"][1]["confirmation"]["version"] += 1
        with self.assertRaisesRegex(ReleaseError, "different dimension card"):
            verify_reference_suite(summary, manifest, geometry)

    def test_rejects_fake_optics_old_history_and_large_case_latency(self):
        summary, manifest, geometry = corpus()
        geometry["results"][2]["captures"][0]["visible"]["maxHorizontal"] = .03
        with self.assertRaisesRegex(ReleaseError, "visible-feature audit"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        summary["references"]["cases"][1]["turns"][2]["preservedRevisions"][0]["glbSha256"] = sha(9998)
        with self.assertRaisesRegex(ReleaseError, "previous revisions"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        case = summary["references"]["cases"][0]
        case["turns"][0]["ms"] = 60_000
        case["activeMs"] = 60_500
        with self.assertRaisesRegex(ReleaseError, "configured build time"):
            verify_reference_suite(summary, manifest, geometry)

    def test_rejects_unverified_scope_and_edit_that_call_the_model(self):
        summary, manifest, geometry = corpus()
        geometry["results"][1]["captures"][1]["scope"]["added"] = 0
        with self.assertRaisesRegex(ReleaseError, "scoped edit"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = corpus()
        summary["references"]["cases"][1]["turns"][2]["calls"] = [{"model": "glm-5.3-flash", "status": "completed"}]
        with self.assertRaisesRegex(ReleaseError, "Slow local edit"):
            verify_reference_suite(summary, manifest, geometry)


if __name__ == "__main__":
    unittest.main()
