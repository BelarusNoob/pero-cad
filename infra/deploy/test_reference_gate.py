import hashlib
import json
import unittest
from copy import deepcopy
from datetime import datetime, timedelta, timezone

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
        if ordinal == 3:
            fixture["openDrawers"] = True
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
        if fixture.get("openDrawers"):
            recorded[-1]["individuallyOpened"] = ["drawer-front-1/panel", "drawer-front-2/panel"]
        inspected.append({"key": key, "pass": True, "errors": [], "captures": captures})
        fixtures.append(fixture)
    manifest = json.dumps({"version": 1, "cases": fixtures}).encode()
    manifest_sha = hashlib.sha256(manifest).hexdigest()
    return {"releaseDigest": digest, "references": {"manifestSha256": manifest_sha, "cases": recorded}}, manifest, {
        "pass": True, "digest": digest, "manifestSha256": manifest_sha, "results": inspected, "errors": [],
    }


def timestamp(offset_ms):
    epoch = datetime(2026, 11, 27, tzinfo=timezone.utc)
    return (epoch + timedelta(milliseconds=offset_ms)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def current_corpus(waiting=155_000, application=5_000):
    summary, manifest, geometry = corpus()
    summary["schema"] = 3
    for index, case in enumerate(summary["references"]["cases"]):
        start = index * 400_000
        first, *next_turns = case["turns"]
        first["ms"] = waiting + application
        first["calls"][0].update(id=identity(1000 + index), reasoningEffort="max", validation="command-validated",
                                 startedAt=timestamp(start + 800), finishedAt=timestamp(start + 1000 + waiting), durationMs=waiting)
        first["timing"] = {"startedAt": timestamp(start), "wallMs": first["ms"], "glmWaitMs": waiting, "applicationMs": application}
        elapsed = start + first["ms"]
        for turn in next_turns:
            elapsed += 900
            turn["timing"] = {"startedAt": timestamp(elapsed), "wallMs": turn["ms"], "glmWaitMs": 0, "applicationMs": turn["ms"]}
            elapsed += turn["ms"]
        case.update(wallMs=first["ms"] + 1400, activeMs=first["ms"] + 500, glmWaitMs=waiting,
                    applicationMs=application + 500)
    stats = {field: {"medianMs": value, "p95Ms": value} for field, value in (
        ("wall", waiting + application + 1400), ("active", waiting + application + 500),
        ("glmWait", waiting), ("application", application + 500),
    )}
    summary["references"]["outcomes"] = {**stats["active"], "timing": {**stats, "targets": {"medianMs": 60_000, "p95Ms": 120_000}}}
    return summary, manifest, geometry


class ReferenceReleaseGateTests(unittest.TestCase):
    def test_long_max_is_accepted_after_full_independent_geometry_readback(self):
        summary, manifest, geometry = current_corpus()
        verify_reference_suite(summary, manifest, geometry)
        self.assertGreater(summary["references"]["outcomes"]["p95Ms"], 120_000)
        with self.assertRaisesRegex(ReleaseError, "configured build time"):
            verify_reference_suite(*current_corpus(waiting=155_000, application=130_000))

    def test_provider_wait_is_the_union_of_timed_attempts(self):
        summary, manifest, geometry = current_corpus()
        first = summary["references"]["cases"][0]["turns"][0]
        complete = first["calls"][0]
        failed = {**complete, "id": identity(999), "status": "failed", "validation": None, "errorCode": "MODEL_INVALID",
                  "finishedAt": timestamp(101_000), "durationMs": 100_000}
        complete.update(startedAt=timestamp(85_950), durationMs=70_000)
        first["calls"].insert(0, failed)
        verify_reference_suite(summary, manifest, geometry)
        first["timing"].update(glmWaitMs=first["ms"], applicationMs=0)
        with self.assertRaisesRegex(ReleaseError, "provider interval union"):
            verify_reference_suite(summary, manifest, geometry)

    def test_new_report_rejects_missing_or_low_ledger_and_slow_local_revision(self):
        summary, manifest, geometry = current_corpus()
        first = summary["references"]["cases"][0]["turns"][0]
        first["calls"][0]["reasoningEffort"] = "low"
        with self.assertRaisesRegex(ReleaseError, "effective max"):
            verify_reference_suite(summary, manifest, geometry)
        first["calls"] = []
        first["timing"].update(glmWaitMs=0, applicationMs=first["ms"])
        with self.assertRaisesRegex(ReleaseError, "No real vision observation"):
            verify_reference_suite(summary, manifest, geometry)
        summary, manifest, geometry = current_corpus()
        edit = summary["references"]["cases"][1]["turns"][2]
        edit["ms"] = 5001
        edit["timing"].update(wallMs=5001, applicationMs=5001)
        with self.assertRaisesRegex(ReleaseError, "Slow local edit"):
            verify_reference_suite(summary, manifest, geometry)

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

    def test_construction_scope_uses_local_geometry_when_the_photo_outline_is_occluded(self):
        summary, manifest, geometry = corpus()
        geometry.update(schema=2, policy="construction")
        photo = geometry["results"][0]["captures"][0]["photo"]
        visible = geometry["results"][2]["captures"][0]["visible"]
        photo.update(silhouetteIoU=.45, boundaryFraction=.08, construction={"pass": True})
        visible.update(maxHorizontal=.22, maxVertical=.34, construction={"pass": True})
        verify_reference_suite(summary, manifest, geometry)
        visible["construction"]["pass"] = False
        with self.assertRaises(ReleaseError):
            verify_reference_suite(summary, manifest, geometry)

    def test_release_accepts_missing_and_historical_studio_metadata(self):
        summary, manifest, geometry = corpus()
        drawers = summary["references"]["cases"][3]
        self.assertNotIn("png", drawers)
        verify_reference_suite(summary, manifest, geometry)
        for png in ({"bytes": 5000, "sha256": sha(650)}, {"bytes": 0}, None):
            with self.subTest(png=png):
                drawers["png"] = png
                verify_reference_suite(summary, manifest, geometry)

    def test_drawer_case_still_requires_two_distinct_individual_controls(self):
        summary, manifest, geometry = corpus()
        drawers = summary["references"]["cases"][3]
        drawers["png"] = {"bytes": 5000, "sha256": sha(650)}
        left, right = drawers.pop("individuallyOpened")
        with self.assertRaisesRegex(ReleaseError, "individual drawer controls failed for furniture-3"):
            verify_reference_suite(summary, manifest, geometry)
        for opened in ([left], [left, left], [left, right, left], [left, {}], [left, " "], {left: True, right: True}):
            with self.subTest(opened=opened):
                drawers["individuallyOpened"] = opened
                with self.assertRaisesRegex(ReleaseError, "individual drawer controls failed for furniture-3"):
                    verify_reference_suite(summary, manifest, geometry)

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

    def test_checks_each_signed_visible_region_instead_of_trusting_the_summary(self):
        summary, old_manifest, geometry = corpus()
        current = json.loads(old_manifest)
        fixture = current["cases"][2]
        first, second = [item["sha256"] for item in fixture["files"]]
        declared = [
            {"id": "outline", "sourceSha256": first, "required": True, "measurement": "projection"},
            {"id": "joint", "sourceSha256": second, "required": True, "measurement": "horizontal-line"},
            {"id": "occluded-top", "sourceSha256": second, "required": False, "measurement": "projection"},
        ]
        fixture["visibleProofRegions"] = declared
        manifest = json.dumps(current).encode()
        digest = hashlib.sha256(manifest).hexdigest()
        geometry["manifestSha256"] = summary["references"]["manifestSha256"] = digest
        visible = geometry["results"][2]["captures"][0]["visible"]
        visible.update(kind="multi-region", sourceHashes=[first, second], silhouetteIoU=.98, boundaryFraction=.009,
                       regions=[
                           {**declared[0], "pass": True, "silhouetteIoU": .98, "boundaryFraction": .007,
                            "heldOut": [{"boundaryFraction": .004}], "axes": [{"boundaryFraction": .008}]},
                           {**declared[1], "pass": True, "boundaryFraction": .009,
                            "samples": [{"boundaryFraction": .003}, {"boundaryFraction": .009}]},
                           {**declared[2], "pass": False, "silhouetteIoU": .90, "boundaryFraction": .03},
                       ])
        verify_reference_suite(summary, manifest, geometry)
        mutations = [
            lambda proof: proof["regions"].pop(1),
            lambda proof: proof["regions"][1].update(required=False),
            lambda proof: proof["regions"][1].update(measurement="projection"),
            lambda proof: proof["regions"][1].update(sourceSha256=first),
            lambda proof: proof["regions"][1]["samples"][0].update(boundaryFraction=.02),
            lambda proof: proof["regions"][0]["axes"][0].update(boundaryFraction=.02),
            lambda proof: proof["regions"][0].update(silhouetteIoU=.94),
            lambda proof: proof.update(silhouetteIoU=.99),
            lambda proof: proof["sourceHashes"].reverse(),
        ]
        for mutation in mutations:
            changed = deepcopy(geometry)
            mutation(changed["results"][2]["captures"][0]["visible"])
            with self.assertRaisesRegex(ReleaseError, "visible-feature audit"):
                verify_reference_suite(summary, manifest, changed)

    def test_binds_the_engineering_and_glb_mullion_checks_to_one_signed_camera(self):
        summary, base, geometry = corpus()
        current = json.loads(base)
        fixture, record = current["cases"][2], summary["references"]["cases"][2]
        physical = geometry["results"][2]["captures"][0]
        first, second = [item["sha256"] for item in fixture["files"]]
        datum = {"version": 1, "sourceSha256": first, "frontQuad": [[0, 0], [200, 0], [200, 100], [0, 100]],
                 "legacyQuad": [[0, 0], [200, 0], [200, 100], [0, 100]], "markersPx": [[60, 51], [140, 54]]}
        fingerprint = hashlib.sha256(json.dumps(list(datum.values()), separators=(",", ":")).encode()).hexdigest()
        fixture["expected"]["features"] = [{"type": "seams", "label": "Glass joints", "sourceDatum": datum,
                                             "datumSha256": fingerprint, "fractions": [.3, .7], "tolerance": .02}]
        fixture["visibleProofRegions"] = [
            {"id": "glass", "sourceSha256": first, "required": True, "measurement": "projection"},
            {"id": "low", "sourceSha256": second, "required": True, "measurement": "projection"},
        ]
        measurement = {"pass": True, "method": "registered-mullions", "sourceSha256": first, "datumSha256": fingerprint,
                       "tolerance": .02, "marks": [
                           {"referencePx": [60, 51], "imagePx": [60.2, 51], "expected": .3, "observed": .301, "legacyDirect": .24},
                           {"referencePx": [140, 54], "imagePx": [139.8, 54], "expected": .7, "observed": .699, "legacyDirect": .68},
                       ]}
        physical["measured"]["checks"].append({"label": "Glass joints", "checked": deepcopy(measurement)})
        record["measured"] = deepcopy(physical["measured"])
        shape = {"pass": True, "silhouetteIoU": .98, "boundaryFraction": .006, "heldOut": [{"boundaryFraction": .004}], "axes": []}
        visible = physical["visible"]
        visible.update(kind="multi-region", sourceHashes=[first, second], silhouetteIoU=.98, boundaryFraction=.006,
                       regions=[{**fixture["visibleProofRegions"][0], **shape, "mullions": measurement},
                                {**fixture["visibleProofRegions"][1], **shape}])
        manifest = json.dumps(current).encode()
        summary["references"]["manifestSha256"] = geometry["manifestSha256"] = hashlib.sha256(manifest).hexdigest()
        verify_reference_suite(summary, manifest, geometry)
        for change in [lambda proof: proof.update(method="legacy-direct"), lambda proof: proof.update(datumSha256=sha(444)),
                       lambda proof: proof.update(sourceSha256=second), lambda proof: proof["marks"][0].update(observed=.31)]:
            altered = deepcopy(geometry)
            change(altered["results"][2]["captures"][0]["visible"]["regions"][0]["mullions"])
            with self.assertRaisesRegex(ReleaseError, "optical mullion datums"):
                verify_reference_suite(summary, manifest, altered)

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
