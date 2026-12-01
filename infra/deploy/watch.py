#!/usr/bin/env python3
"""Poll the verified release pointer, install one pinned pair, and gate promotion on QA."""

import argparse
import base64
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
from tempfile import NamedTemporaryFile
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

REGISTRY = "ghcr.io"
NAMESPACE = "belarusnoob"
REPOSITORY = f"{NAMESPACE}/pero-cad-release"
ORIGIN = f"https://{REGISTRY}"
SOURCE = "https://github.com/belarusnoob/pero-cad"
PLATFORM = "linux/amd64"
MEDIA = "application/vnd.oci.image.manifest.v1+json"
RELEASE_TYPE = "application/vnd.pero.cad.release.v1+json"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
REVISION = re.compile(r"[0-9a-f]{40}\Z")
CONTAINER_ID = re.compile(r"[0-9a-f]{12,64}\Z")
ACCEPTANCE_SCHEMA = 3
REFERENCE_TIME_TARGETS = {"medianMs": 60_000, "p95Ms": 120_000}
LOCAL_EDIT_LIMIT_MS = 5_000
FATAL_PROVIDER_ERRORS = {"PROVIDER_AUTH", "PROVIDER_RATE_LIMIT", "PROVIDER_MODEL_MISMATCH", "RECEIPT_UNAVAILABLE"}
PAYLOAD_KEYS = {"schemaVersion", "revision", "platform", "web", "opencode", "opencodeInputs"}
RETENTION_FINGERPRINT_DOMAIN = b"pero-cad/production-retention/v1:"
RETENTION_SNAPSHOT = "production-release-pins.json"
ACTIVE_TURNS = "FROM web_turns WHERE status IN ('queued', 'running')"
ACTIVE_IMPORTS = "FROM cad_import_jobs WHERE status IN ('queued', 'running')"
IMPORT_TABLE_EXISTS = r"""SELECT to_regclass('public.cad_import_jobs') IS NOT NULL AS import_table_exists
\gset"""
ACTIVE = rf"""{IMPORT_TABLE_EXISTS}
\if :import_table_exists
SELECT (SELECT count(*) {ACTIVE_TURNS}) + (SELECT count(*) {ACTIVE_IMPORTS});
\else
SELECT count(*) {ACTIVE_TURNS};
\endif
"""
DEFERRED = "Release deferred until a free admission window is available."

# An enqueue holds FOR SHARE until its turn has been inserted and committed.
# Lock first, then observe the latest turns in a separate READ COMMITTED
# statement. SKIP LOCKED lets an already started admission finish unhindered.
CLAIM_IDLE = rf"""BEGIN ISOLATION LEVEL READ COMMITTED;
WITH locked_gate AS (
  SELECT singleton FROM web_release_gate WHERE singleton AND NOT paused
  FOR UPDATE SKIP LOCKED
)
SELECT EXISTS (SELECT 1 FROM locked_gate) AS gate_locked,
       EXISTS (SELECT 1 FROM web_release_gate WHERE singleton) AS gate_present
\gset
\if :gate_locked
{IMPORT_TABLE_EXISTS}
\if :import_table_exists
SELECT NOT EXISTS (SELECT 1 {ACTIVE_IMPORTS}) AS imports_idle
\gset
\else
\set imports_idle true
\endif
WITH claimed AS (
  UPDATE web_release_gate SET paused=true
  WHERE singleton AND :'imports_idle'::boolean AND NOT EXISTS (SELECT 1 {ACTIVE_TURNS})
  RETURNING singleton
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM claimed) THEN 'claimed' ELSE 'busy' END;
\elif :gate_present
SELECT 'busy';
\else
SELECT 'missing';
\endif
COMMIT;
"""


class ReleaseError(RuntimeError):
    pass


def check(condition, message):
    if not condition:
        raise ReleaseError(message)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def hash_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def release_data(value, *, staging=False):
    check(isinstance(value, dict) and set(value) == PAYLOAD_KEYS, "Unexpected release fields.")
    check(type(value["schemaVersion"]) is int and value["schemaVersion"] == 1
          and value["platform"] == PLATFORM, "Unsupported release format or platform.")
    check(isinstance(value["revision"], str) and REVISION.fullmatch(value["revision"]), "Invalid source revision.")
    package = "pero-cad-staging" if staging else "pero-cad"
    for name in ("web", "opencode"):
        ref = value[name]
        prefix = f"{REGISTRY}/{NAMESPACE}/{package}-{name}@"
        check(isinstance(ref, str) and ref.startswith(prefix) and DIGEST.fullmatch(ref[len(prefix):]),
              f"The {name} reference is outside the release contract.")
    check(isinstance(value["opencodeInputs"], str) and DIGEST.fullmatch(value["opencodeInputs"]),
          "Invalid OpenCode input digest.")
    return value


def record(value, *, staging=False):
    check(isinstance(value, dict) and isinstance(value.get("manifestDigest"), str)
          and DIGEST.fullmatch(value["manifestDigest"]), "Invalid saved release record.")
    release_data({name: value.get(name) for name in PAYLOAD_KEYS}, staging=staging)
    return value


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http(url, headers, limit):
    try:
        try:
            response = build_opener(NoRedirect).open(Request(url, headers=headers), timeout=25)
        except HTTPError as error:
            response = error
        with response:
            code = response.getcode()
            data = response.read(limit + 1) if code == 200 else b""
            check(len(data) <= limit, "The registry response is too large.")
            return code, {name.lower(): value for name, value in response.headers.items()}, data
    except (URLError, TimeoutError, OSError):
        raise ReleaseError("The registry request failed.") from None


class Registry:
    def __init__(self, auth_file, request=http, *, staging=False):
        self.auth_file = auth_file
        self.staging = staging
        self.repository = f"{NAMESPACE}/pero-cad-staging-release" if staging else REPOSITORY
        self.pointer = "staging" if staging else "stable"
        self.request = request
        self.token = None

    def login(self, challenge):
        check(challenge.lower().startswith("bearer "), "Unsupported GHCR challenge.")
        params = dict(re.findall(r'([a-z][a-z_]+)="([^"\r\n]+)"', challenge[7:], re.I))
        scope = f"repository:{self.repository}:pull"
        check(params.get("realm") == ORIGIN + "/token" and params.get("service") == REGISTRY,
              "The registry offered an unexpected authorization origin.")
        check(params.get("scope", scope) == scope, "The registry offered an unexpected authorization scope.")
        try:
            auths = json.loads(self.auth_file.read_text())["auths"]
            auth = (auths.get(REGISTRY) or auths.get(ORIGIN) or {})["auth"]
            check(isinstance(auth, str) and ":" in base64.b64decode(auth, validate=True).decode(),
                  "Invalid GHCR Docker credentials.")
        except (OSError, KeyError, TypeError, ValueError, UnicodeError):
            raise ReleaseError("GHCR read credentials are unavailable in the Docker configuration.") from None
        url = ORIGIN + "/token?" + urlencode({"service": REGISTRY, "scope": scope})
        code, _, body = self.request(url, {"Authorization": "Basic " + auth}, 32_768)
        check(code == 200, f"GHCR authorization returned HTTP {code}.")
        reply = json.loads(body)
        token = reply.get("token") or reply.get("access_token")
        check(isinstance(token, str) and len(token) < 16000 and re.fullmatch(r"[A-Za-z0-9_.~+/=-]+", token),
              "Invalid GHCR authorization response.")
        self.token = token

    def fetch(self, path, limit, blob=False):
        url = ORIGIN + "/v2/" + self.repository + "/" + path
        headers = {"Accept": "application/octet-stream" if blob else MEDIA}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        code, meta, body = self.request(url, headers, limit)
        if code == 401:
            self.login(meta.get("www-authenticate", ""))
            headers["Authorization"] = "Bearer " + self.token
            code, meta, body = self.request(url, headers, limit)
        for _ in range(4):
            if code not in (301, 302, 303, 307, 308):
                break
            check(blob and meta.get("location"), "Unexpected registry redirect.")
            url = urljoin(url, meta["location"])
            target = urlsplit(url)
            check(target.scheme == "https" and target.hostname and not target.username and not target.password
                  and target.port in (None, 443), "Unsafe blob redirect.")
            if target.hostname != REGISTRY:
                headers.pop("Authorization", None)
            code, meta, body = self.request(url, headers, limit)
        check(code == 200, f"GHCR returned HTTP {code}.")
        return meta, body

    def stable(self, cached=None):
        return self.at_pointer(cached)

    def at_pointer(self, cached=None):
        headers, raw = self.fetch(f"manifests/{self.pointer}", 262_144)
        digest = headers.get("docker-content-digest", "")
        check(DIGEST.fullmatch(digest) and hash_bytes(raw) == digest, "GHCR manifest digest does not match its contents.")
        manifest = json.loads(raw)
        check(isinstance(manifest, dict) and type(manifest.get("schemaVersion")) is int and manifest["schemaVersion"] == 2
              and manifest.get("mediaType") == MEDIA and manifest.get("artifactType") == RELEASE_TYPE,
              "Unexpected OCI release artifact.")
        layers = manifest.get("layers")
        check(isinstance(layers, list) and len(layers) == 1, "The release must have one JSON layer.")
        layer = layers[0]
        check(isinstance(layer, dict) and layer.get("mediaType") == "application/json" and type(layer.get("size")) is int
              and 0 < layer["size"] <= 16_384 and isinstance(layer.get("digest"), str)
              and DIGEST.fullmatch(layer["digest"])
              and layer.get("annotations", {}).get("org.opencontainers.image.title") == "release.json",
              "Unexpected OCI release layer.")
        if cached and cached.get("manifestDigest") == digest:
            return record(cached, staging=self.staging)
        _, raw = self.fetch("blobs/" + layer["digest"], 16_384, blob=True)
        check(len(raw) == layer["size"] and hash_bytes(raw) == layer["digest"], "GHCR release blob failed verification.")
        data = release_data(json.loads(raw), staging=self.staging)
        annotation = manifest.get("annotations", {}).get("org.opencontainers.image.revision")
        check(annotation is None or annotation == data["revision"], "The release revision does not match the manifest.")
        return {"manifestDigest": digest, **data}


def sync_directory(path):
    if os.name == "posix":
        directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def atomic(path, contents, mode=None):
    with NamedTemporaryFile(dir=path.parent, prefix="." + path.name + "-", delete=False) as stream:
        target = Path(stream.name)
        try:
            if mode is not None:
                target.chmod(mode)
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            target.unlink(missing_ok=True)
            raise
    try:
        os.replace(target, path)
        sync_directory(path.parent)
    finally:
        target.unlink(missing_ok=True)


def atomic_json(path, value, mode=None):
    atomic(path, (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode(), mode)


def fingerprint(root, sidecar_inputs):
    key_file = root / "state/fingerprint.key"
    if not key_file.exists():
        atomic(key_file, secrets.token_bytes(32))
    key = key_file.read_bytes()
    check(len(key) == 32, "Invalid provider fingerprint key.")
    values = {"opencodeInputs": sidecar_inputs}
    for filename in ("go.env", "web.env", "opencode.env"):
        for line in (root / "secrets" / filename).read_text().splitlines():
            name, equals, value = line.partition("=")
            if equals and name.strip().startswith(("OPENCODE_", "PERO_OPENCODE_", "PROVIDER_")):
                values[filename + "/" + name.strip()] = value.strip()
    return hmac.new(key, json.dumps(values, sort_keys=True).encode(), hashlib.sha256).hexdigest()


def timing_count(value):
    return type(value) is int and 0 <= value <= 2**53 - 1


def utc_milliseconds(value):
    if isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", value, flags=re.ASCII):
        try:
            elapsed = datetime.fromisoformat(value) - datetime(1970, 1, 1, tzinfo=timezone.utc)
            return (elapsed.days * 86_400 + elapsed.seconds) * 1000 + elapsed.microseconds // 1000
        except ValueError:
            pass


def live_max_call(call):
    return (isinstance(call, dict) and call.get("providerId") == "opencode-go" and
            call.get("modelId", call.get("model")) == "glm-5.3-flash" and call.get("reasoningEffort") == "max")


def proven_max_observation(call):
    return (live_max_call(call) and call.get("status") == "completed" and call.get("validation") == "command-validated" and
            call.get("errorCode") is None and isinstance(call.get("operation"), str) and
            re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", call["operation"]) is not None)


def verify_turn_timing(timing, wall_ms, calls, scope):
    start = utc_milliseconds(timing.get("startedAt")) if isinstance(timing, dict) else None
    check(start is not None and timing_count(wall_ms) and isinstance(calls, list), f"Missing turn timing or provider ledger for {scope}.")
    end = start + wall_ms
    spans, seen = [], set()
    for call in calls:
        check(live_max_call(call), f"Every live GLM attempt must report effective max reasoning for {scope}.")
        identifier, status, error = call.get("id"), call.get("status"), call.get("errorCode")
        check(isinstance(identifier, str) and identifier and identifier not in seen, f"Missing or repeated provider identity for {scope}.")
        seen.add(identifier)
        check((status == "completed" and error is None) or
              (status == "failed" and isinstance(error, str) and error and error not in FATAL_PROVIDER_ERRORS),
              f"Unfinished or fatal provider attempt for {scope}.")
        registered, finished = (utc_milliseconds(call.get(key)) for key in ("startedAt", "finishedAt"))
        duration = call.get("durationMs")
        check(registered is not None and finished is not None and registered <= finished and timing_count(duration) and
              duration <= finished - registered + 1, f"Missing or inconsistent provider transport timing for {scope}.")
        left, right = max(start, finished - duration), min(end, finished)
        if right > left:
            spans.append((left, right))
    last, waiting = start, 0
    for left, right in sorted(spans):
        waiting += max(0, right - max(left, last))
        last = max(last, right)
    checked = {"startedAt": timing["startedAt"], "wallMs": wall_ms,
               "glmWaitMs": waiting, "applicationMs": wall_ms - waiting}
    check(timing == checked and all(timing_count(timing[key]) for key in ("wallMs", "glmWaitMs", "applicationMs")),
          f"Browser timing does not match the provider interval union for {scope}.")


def verified_build_timings(turns, scope):
    timings = [turn["timing"] for turn in turns]
    starts = [utc_milliseconds(timing["startedAt"]) for timing in timings]
    wall = starts[-1] - starts[0] + timings[-1]["wallMs"]
    active = sum(timing["wallMs"] for timing in timings)
    waiting = sum(timing["glmWaitMs"] for timing in timings)
    check(wall >= 0 and active > 0 and wall + 1 >= active and all(
        before + timing["wallMs"] <= after + 1
        for before, after, timing in zip(starts, starts[1:], timings)
    ), f"The construction timing windows overlap for {scope}.")
    return {"wallMs": wall, "activeMs": active, "glmWaitMs": waiting, "applicationMs": active - waiting}


def build_time_percentiles(timings):
    def summarize(key):
        values = sorted(timing[key] for timing in timings)
        return {"medianMs": values[(len(values) - 1) // 2], "p95Ms": values[(95 * len(values) + 99) // 100 - 1]}

    return {"wall": summarize("wallMs"), "active": summarize("activeMs"),
            "glmWait": summarize("glmWaitMs"), "application": summarize("applicationMs"), "targets": REFERENCE_TIME_TARGETS}


def verify_acceptance(summary, release, mode, *, require_current=False):
    check(isinstance(summary, dict), "Invalid browser QA summary.")
    cases = summary.get("cases")
    schema = summary.get("schema")
    check(not require_current or schema == ACCEPTANCE_SCHEMA, "The candidate must provide schema 3 max-GLM timing evidence.")
    check(type(schema) is int and schema in (1, 2, ACCEPTANCE_SCHEMA) and summary.get("origin") == "https://cad.peromebel.by"
          and summary.get("status") == "passed" and summary.get("mode") == mode
          and summary.get("releaseDigest") == release["web"].split("@", 1)[1] and isinstance(cases, list)
          and all(isinstance(case, dict) for case in cases),
          "Browser QA did not accept the expected release and mode.")
    check(mode in ("mini", "public"), "Invalid browser QA mode.")
    leaves = [case.get("expectedLeaves") for case in cases]
    check(len(leaves) == (1 if mode == "mini" else 2) and all(count in (2, 3) for count in leaves)
          and (mode == "mini" or leaves[0] != leaves[1]), "Browser QA did not verify the required source images.")

    fields = ("promptTokens", "completionTokens", "reasoningTokens", "cachedTokens")
    perception = "furniture_perceive_casework"

    def count(value):
        return type(value) is int and 0 <= value <= 2**53 - 1

    def timestamp(value):
        if isinstance(value, str):
            try:
                parsed = datetime.fromisoformat(value)
                if parsed.utcoffset() is not None:
                    return parsed
            except ValueError:
                pass

    def usage_totals(calls):
        per_call = [call.get("usage") if isinstance(call.get("usage"), dict) else {} for call in calls]
        totals = {"calls": len(calls), "callsWithUsage": sum(any(count(item.get(field)) for field in fields) for item in per_call)}
        for field in fields:
            if all(count(item.get(field)) for item in per_call):
                value = sum(item[field] for item in per_call)
                if count(value):
                    totals[field] = value
        return totals

    def check_totals(summary_usage, calls, message):
        check(isinstance(summary_usage, dict) and all(count(value) for value in summary_usage.values())
              and summary_usage == usage_totals(calls), message)

    all_calls = []
    for case, leaf_count in zip(cases, leaves):
        check(case.get("status") == "passed" and case.get("editRequested") is True
              and case.get("modelId") == "opencode-go/glm-5.3-flash",
              "The OpenCode Go GLM-5.3-Flash cabinet case did not pass.")
        revision_ids = []
        b3d_digests = []
        case_calls = []
        for name, number, width, shelves in (("create", 1, 600, 1), ("edit", 2, 800, 2)):
            phase = case.get(name)
            check(isinstance(phase, dict), f"Missing browser QA {name} evidence.")
            calls = phase.get("providerCalls")
            check(isinstance(calls, list) and all(
                isinstance(call, dict) and call.get("providerId") == "opencode-go"
                and call.get("modelId") == "glm-5.3-flash" for call in calls
            ), f"Browser QA {name} did not use exact OpenCode Go GLM-5.3-Flash receipts.")
            if schema == 1:
                check(any(call.get("stage") == "planning" and call.get("status") == "completed"
                          and call.get("validation") == "command-validated" for call in calls),
                      f"Browser QA {name} is missing validated OpenCode Go GLM-5.3-Flash receipts.")
            elif name == "edit":
                check(not calls and phase.get("execution") == "local-parameters",
                      "Browser QA edit is missing a verified local parameter change with zero model calls.")
            else:
                check(1 <= len(calls) <= 2 and calls[-1].get("stage") == "reference"
                      and calls[-1].get("status") == "completed" and calls[-1].get("validation") == "command-validated"
                      and calls[-1].get("operation") == perception and calls[-1].get("errorCode") is None,
                      "Browser QA create did not prove one final validated furniture perception call.")
                if len(calls) == 2:
                    failed, completed = calls
                    check(failed.get("status") == "failed" and failed.get("stage") == "reference"
                          and failed.get("errorCode") == "MODEL_INVALID" and failed.get("validation") is None
                          and failed.get("operation") in (None, perception),
                          "Browser QA create permits only one preceding MODEL_INVALID reference attempt.")
                    timeline = [timestamp(call.get(field)) for call in calls for field in ("startedAt", "finishedAt")]
                    ids = [call.get("id") for call in calls]
                    check(all(isinstance(id_, str) and id_ for id_ in ids) and ids[0] != ids[1]
                          and all(timeline) and timeline == sorted(timeline), "Invalid provider recovery sequence.")
                for call in calls:
                    use = call.get("usage")
                    check(count(call.get("durationMs")) and isinstance(use, dict)
                          and count(use.get("promptTokens")) and use["promptTokens"] > 0
                          and count(use.get("completionTokens")) and (call["status"] == "failed" or use["completionTokens"] > 0)
                          and all(key in fields and count(value) for key, value in use.items()),
                          "Browser QA create is missing measured provider duration or tokens for an attempt.")
            revision, artifacts = phase.get("revision"), phase.get("artifacts")
            check(isinstance(revision, dict) and revision.get("number") == number
                  and isinstance(revision.get("id"), str) and revision["id"],
                  f"Browser QA {name} is missing its published revision.")
            dimensions = artifacts.get("dimensions") if isinstance(artifacts, dict) else None
            check(isinstance(dimensions, list) and len(dimensions) == 3
                  and isinstance(dimensions[0], (int, float)) and abs(dimensions[0] - width) <= 0.101
                  and artifacts.get("leaves") == leaf_count and artifacts.get("shelves") == shelves,
                  f"Browser QA {name} did not verify the requested width, leaves and shelves.")
            if schema >= 2:
                check_totals(phase.get("tokenUsage"), calls, f"Browser QA {name} token totals differ from its receipts.")
                elapsed, published, inspected = phase.get("elapsedToB3dMs"), phase.get("downloadableB3d"), artifacts.get("b3d")
                check(count(elapsed) and elapsed > 0 and (schema >= ACCEPTANCE_SCHEMA or elapsed >= sum(call["durationMs"] for call in calls))
                      and isinstance(published, dict) and isinstance(inspected, dict)
                      and count(published.get("bytes")) and published["bytes"] > 12 and published["bytes"] == inspected.get("bytes")
                      and isinstance(published.get("sha256"), str) and re.fullmatch(r"[a-f0-9]{64}", published["sha256"])
                      and published["sha256"] == inspected.get("sha256"),
                      f"Browser QA {name} is missing the timed published B3D download.")
                if schema == ACCEPTANCE_SCHEMA:
                    check(phase.get("wallMs") == elapsed, f"Browser QA {name} wall time differs from the B3D download.")
                    verify_turn_timing(phase.get("timing"), elapsed, calls, f"browser QA {name}")
                    if name == "edit":
                        check(elapsed <= LOCAL_EDIT_LIMIT_MS, "Browser QA local edit exceeded five seconds.")
                b3d_digests.append(published["sha256"])
                case_calls.extend(calls)
            revision_ids.append(revision["id"])
        check(revision_ids[0] != revision_ids[1] and case.get("firstRevisionPreserved") is True,
              "Browser QA did not preserve the original cabinet revision.")
        if schema >= 2:
            check(b3d_digests[0] != b3d_digests[1], "Browser QA edit published the unchanged B3D.")
            check_totals(case.get("tokenUsage"), case_calls, "Browser QA cabinet token totals differ from its receipts.")
            all_calls.extend(case_calls)
    if schema >= 2:
        check_totals(summary.get("tokenUsage"), all_calls, "Browser QA token totals differ from the accepted cases.")


def reference_inventory(manifest_bytes, previous):
    cases = json.loads(manifest_bytes).get("cases") or []
    inventory = {}
    for case in cases:
        prompt = case.get("prompt")
        sources = [item.get("sha256") for item in case.get("files", [])]
        check(isinstance(prompt, str) and prompt.strip() and all(isinstance(value, str) and
              re.fullmatch("[0-9a-f]{64}", value) for value in sources), "Incomplete source identity in the release corpus.")
        steps = [{"textSha256": hashlib.sha256(step["text"].strip().replace("\r\n", "\n").encode()).hexdigest(),
                  "sourceHashes": [f["sha256"] for f in step["files"]]} for step in case.get("refinements", [])]
        inventory[case["key"]] = {"promptSha256": hashlib.sha256(prompt.encode()).hexdigest(), "sourceHashes": sources,
                                  "refinements": steps}
        if case.get("compoundProof"):
            inventory[case["key"]]["compoundProofSha256"] = case.get("compoundProofSha256")
        if case.get("compoundConstruction"):
            inventory[case["key"]]["compoundConstruction"] = case["compoundConstruction"]
    for key, earlier in previous.items():
        current = inventory.get(key)
        check(current and current["promptSha256"] == earlier["promptSha256"],
              f"The previous employee request is missing or was rewritten for {key}.")
        # A second independent view may be added. Every earlier photo retains its ordering.
        current_sources = iter(current["sourceHashes"])
        check(all(wanted in current_sources for wanted in earlier["sourceHashes"]),
              f"An earlier original attachment is missing or reordered for {key}.")
        old_steps = earlier.get("refinements") or []
        check(current["refinements"][:len(old_steps)] == old_steps, f"An earlier component request or reference is missing for {key}.")
        if earlier.get("compoundProofSha256"):
            check(current.get("compoundProofSha256") == earlier["compoundProofSha256"],
                  f"The frozen compound checks are missing or changed for {key}.")
        if earlier.get("compoundConstruction"):
            check(current.get("compoundConstruction") == earlier["compoundConstruction"],
                  f"The signed component checks are missing or changed for {key}.")
    return inventory


def verify_reference_suite(summary, manifest_bytes, geometry):
    manifest = json.loads(manifest_bytes)
    ref = summary.get("references") or {}
    actual = ref.get("cases") or []
    expected = manifest.get("cases") or []
    completed = geometry.get("results") or []
    timed = summary.get("schema") == ACCEPTANCE_SCHEMA
    construction_mode = geometry.get("schema") == 2 and geometry.get("policy") == "construction"

    def hex_hash(value):
        return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None

    def identifier(value):
        return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", value) is not None

    def fraction(value, lo, hi):
        return type(value) in (int, float) and lo <= value <= hi

    def photo_ok(photo):
        return photo.get("pass") is True and fraction(photo.get("silhouetteIoU"), .95, 1) and fraction(photo.get("boundaryFraction"), 0, .01)

    def construction_ok(proof):
        local = proof.get("construction")
        return proof.get("pass") is True and isinstance(local, dict) and local.get("pass") is True

    def regions_ok(visible, declared, hashes):
        regions = visible.get("regions")
        fields = ("id", "sourceSha256", "required", "measurement")
        if not (visible.get("kind") == "multi-region" and isinstance(declared, list) and isinstance(regions, list) and
                len(declared) == len(regions) >= 2 and all(isinstance(region, dict) for region in [*declared, *regions]) and
                all(set(stamp) == set(fields) and isinstance(stamp["id"], str) and stamp["id"] and
                    hex_hash(stamp["sourceSha256"]) and stamp["sourceSha256"] in hashes and type(stamp["required"]) is bool and
                    stamp["measurement"] in ("projection", "horizontal-line") for stamp in declared) and
                len({stamp["id"] for stamp in declared}) == len(declared)):
            return False
        if ([{field: region.get(field) for field in fields} for region in regions] != declared or
                any(type(region.get("required")) is not bool for region in regions) or
                visible.get("sourceHashes") != list(dict.fromkeys(stamp["sourceSha256"] for stamp in declared))):
            return False
        required = [region for region in regions if region["required"]]
        if construction_mode:
            return construction_ok(visible) and all(construction_ok(region) for region in required)
        projected = [region for region in required if region["measurement"] == "projection"]
        if not projected:
            return False
        for region in required:
            if region.get("pass") is not True or not fraction(region.get("boundaryFraction"), 0, .01):
                return False
            points = region.get("heldOut") if region["measurement"] == "projection" else region.get("samples")
            if not (isinstance(points, list) and len(points) >= (1 if region["measurement"] == "projection" else 2) and
                    all(isinstance(point, dict) and fraction(point.get("boundaryFraction"), 0, .01) for point in points)):
                return False
            if region["measurement"] == "projection":
                axes = region.get("axes")
                if not (photo_ok(region) and isinstance(axes, list) and all(isinstance(mark, dict) and
                        fraction(mark.get("boundaryFraction"), 0, .01) for mark in axes)):
                    return False
        return (photo_ok(visible) and visible["silhouetteIoU"] == min(region["silhouetteIoU"] for region in projected)
                and visible["boundaryFraction"] == max(region["boundaryFraction"] for region in required))

    def mullions_ok(case, physical, hashes):
        def points_ok(points, count):
            return isinstance(points, list) and len(points) == count and all(
                isinstance(point, list) and len(point) == 2 and all(fraction(value, 0, 40000) for value in point)
                for point in points)

        features = [feature for feature in (case.get("expected") or {}).get("features", [])
                    if feature.get("type") == "seams" and "sourceDatum" in feature]
        visible = physical.get("visible") or {}
        calibrated = [region for region in visible.get("regions", []) if "mullions" in region]
        if len(calibrated) != len(features):
            return False
        for feature, region in zip(features, calibrated):
            datum, digest, tolerance = feature.get("sourceDatum"), feature.get("datumSha256"), feature.get("tolerance")
            fractions = feature.get("fractions")
            fields = ("version", "sourceSha256", "frontQuad", "legacyQuad", "markersPx")
            if not (isinstance(datum, dict) and set(datum) == set(fields) and type(datum["version"]) is int and
                    datum["version"] == 1 and datum["sourceSha256"] in hashes and datum["sourceSha256"] == region.get("sourceSha256") and
                    points_ok(datum["frontQuad"], 4) and points_ok(datum["legacyQuad"], 4) and points_ok(datum["markersPx"], 2) and
                    isinstance(fractions, list) and len(fractions) == 2 and all(fraction(value, 0, 1) for value in fractions) and
                    region.get("required") is True and region.get("measurement") == "projection" and
                    hex_hash(digest) and fraction(tolerance, 1e-9, .02) and
                    hashlib.sha256(json.dumps([datum[field] for field in fields], separators=(",", ":")).encode()).hexdigest() == digest):
                return False
            matching = [item.get("checked") for item in (physical.get("measured") or {}).get("checks", [])
                        if item.get("label") == feature.get("label")]
            if len(matching) != 1:
                return False
            values = []
            for proof in (matching[0], region.get("mullions")):
                if not (isinstance(proof, dict) and proof.get("pass") is True and proof.get("method") == "registered-mullions" and
                        proof.get("sourceSha256") == datum["sourceSha256"] and proof.get("datumSha256") == digest and
                        proof.get("tolerance") == tolerance and isinstance(proof.get("marks"), list) and len(proof["marks"]) == 2):
                    return False
                measured = []
                for point, expected, mark in zip(datum["markersPx"], fractions, proof["marks"], strict=True):
                    if not (isinstance(mark, dict) and mark.get("referencePx") == point and mark.get("expected") == expected and
                            points_ok([mark.get("imagePx")], 1) and mark["imagePx"][1] == point[1] and
                            fraction(mark.get("observed"), max(0, expected - tolerance), min(1, expected + tolerance)) and
                            fraction(mark.get("legacyDirect"), 0, 1)):
                        return False
                    measured.append(mark["observed"])
                values.append(measured)
            if any(abs(scene - mesh) > .0001 for scene, mesh in zip(*values, strict=True)):
                return False
        return True

    check(manifest.get("version") == 1 and isinstance(expected, list) and len(expected) >= 13 and
          all(isinstance(c, dict) and isinstance(c.get("key"), str) and isinstance(c.get("files"), list) for c in expected) and
          len({c["key"] for c in expected}) == len(expected), "Invalid configured furniture corpus.")
    check(isinstance(actual, list) and all(isinstance(c, dict) for c in actual) and
          isinstance(completed, list) and all(isinstance(c, dict) for c in completed), "Invalid reference acceptance records.")
    check(ref.get("manifestSha256") == hashlib.sha256(manifest_bytes).hexdigest() and expected
          and [c.get("key") for c in actual] == [c["key"] for c in expected],
          "The reference acceptance did not use the complete configured furniture corpus.")
    check(geometry.get("digest") == summary.get("releaseDigest") and geometry.get("manifestSha256") == ref["manifestSha256"] and
          geometry.get("pass") is True and geometry.get("errors") == [] and
          [g.get("key") for g in completed] == [c["key"] for c in expected],
          "Independent CAD verification is missing for this release.")
    times = []
    measured_timings = []
    project_ids = set()
    for run, case, inspected in zip(actual, expected, completed):
        key, turns, count = case["key"], run.get("turns"), run.get("requestsToVerified")
        project = run.get("projectId")
        check(identifier(project) and project not in project_ids, f"Missing or reused QA project for {key}.")
        project_ids.add(project)
        files = case["files"]
        hashes = [file["sha256"] for file in files]
        check(run.get("status") == "passed" and type(count) is int and 1 <= count <= 3
              and isinstance(turns, list) and len(turns) == count + len(case.get("edits", []))
              and all(isinstance(turn, dict) for turn in turns) and run.get("sourceHashes") == hashes,
              f"Missing verified furniture or source images for {key}.")
        attachments = run.get("sourceAttachments")
        check(isinstance(attachments, list) and len(attachments) == len(files) and
              all(isinstance(a, dict) and identifier(a.get("id")) and a.get("sha256") == f["sha256"] and a.get("name") == f["name"]
                  for a, f in zip(attachments, files)) and len({a["id"] for a in attachments}) == len(attachments),
              f"The original ordered attachments lack owner-project verification for {key}.")
        if case.get("sourceTextSha256"):
            text_sha = case["sourceTextSha256"]
            check(hex_hash(text_sha) and text_sha == hashlib.sha256(case["prompt"].strip().replace("\r\n", "\n").encode()).hexdigest()
                  and turns[0].get("sourceTextSha256") == text_sha, f"The exact employee message was not submitted for {key}.")
        if case.get("projectName"):
            check(run.get("projectName") == case["projectName"], f"The named employee retest is missing for {key}.")
        source_ids = [a["id"] for a in attachments]
        turn_ids = [turn.get("turnId") for turn in turns]
        check(all(identifier(value) for value in turn_ids) and len(set(turn_ids)) == len(turn_ids) and
              run.get("sourceTurnId") == turn_ids[0], f"The first source turn or its timeline was substituted for {key}.")
        refinements = case.get("refinements") or []
        amended = []
        for index, turn in enumerate(turns):
            check(type(turn.get("submissions")) is int and turn["submissions"] == 1 and turn.get("sourceAttachments") == attachments and
                  isinstance(turn.get("calls"), list) and type(turn.get("ms")) is int and turn["ms"] >= 0,
                  f"Missing per-turn source or timing evidence for {key}.")
            if timed:
                verify_turn_timing(turn.get("timing"), turn["ms"], turn["calls"], f"{key} turn {index + 1}")
                if turn.get("execution") == "local-parameters" or turn.get("button") == "Да, построить":
                    check(not turn["calls"], f"A local turn called the model for {key}.")
            if "refinement" in turn:
                addition = turn["refinement"]
                k = len(amended)
                check(isinstance(addition, dict) and k < len(refinements) and index > 0 and index < count and
                      turn.get("action") == "message" and addition.get("index") == k,
                      f"Unexpected component reference in {key}.")
                extra = addition.get("attachments") or []
                original = refinements[k]
                check([(f.get("name"), f.get("sha256")) for f in extra] == [(f["name"], f["sha256"]) for f in original["files"]]
                      and addition.get("textSha256") == hashlib.sha256(original["text"].strip().replace("\r\n", "\n").encode()).hexdigest(),
                      f"A component reference photo or request has changed in {key}.")
                for file in extra:
                    check(identifier(file.get("id")) and file["id"] not in source_ids, f"A component reference replaced a source in {key}.")
                    source_ids.append(file["id"])
                amended.append((turn["turnId"], addition))
            previous = turns[index - 1].get("pendingCard") if index else None
            confirmed = turn.get("confirmation")
            if confirmed is not None or turn.get("button") == "Да, построить":
                check(isinstance(confirmed, dict) and isinstance(previous, dict) and turn.get("action") == "button" and
                      turn.get("button") == "Да, построить" and turn.get("revisionId") and
                      identifier(previous.get("id")) and type(previous.get("version")) is int and previous["version"] > 0 and hex_hash(previous.get("groupsSha256")) and
                      confirmed == {**previous, "sourceAttachmentIds": source_ids}, f"A different dimension card or source set was confirmed for {key}.")
        build = turns[count - 1]
        captures = inspected.get("captures")
        ready = [turn for turn in turns if turn.get("revisionId")]
        check(inspected.get("pass") is True and inspected.get("errors") == [] and isinstance(captures, list) and ready and
              len(captures) == len(ready) and all(isinstance(r, dict) for r in captures),
              f"No independent native and GLB readback for {key}.")
        history = []
        physical_by_id = {}
        for number, (turn, capture) in enumerate(zip(ready, captures), 1):
            revision = turn["revisionId"]
            check(identifier(revision) and revision not in physical_by_id and turn.get("status") == "ready" and
                  type(turn.get("number")) is int and turn["number"] == number, f"Invalid or repeated revision for {key}.")
            stamp = {field: capture.get(field) for field in ("revisionId", "number", "b3dSha256", "glbSha256", "sceneSha256", "parts", "khronosErrors")}
            if "approvedSha256" in capture:
                stamp["approvedSha256"] = capture["approvedSha256"]
            check(capture.get("nativeVerified") is True and capture.get("glbVerified") is True and
                  type(stamp["khronosErrors"]) is int and stamp["khronosErrors"] == 0 and
                  type(stamp["parts"]) is int and stamp["parts"] > 0 and
                  stamp["revisionId"] == revision and stamp["number"] == number and
                  all(hex_hash(stamp[key]) for key in ("b3dSha256", "glbSha256", "sceneSha256")) and
                  ("approvedSha256" not in stamp or hex_hash(stamp["approvedSha256"])) and
                  (not turn.get("confirmation") or "approvedSha256" in stamp) and
                  stamp["b3dSha256"] == turn.get("sha256") and stamp == turn.get("capture"),
                  f"The independent capture does not match the published revision bytes for {key}.")
            check(turn.get("preservedRevisions") == history, f"The previous revisions were not rechecked after a write for {key}.")
            history.append({field: stamp[field] for field in ("revisionId", "number", "b3dSha256", "glbSha256", "sceneSha256")})
            physical_by_id[revision] = capture
        physical = physical_by_id.get(build.get("revisionId"), {})
        check(len(amended) == len(refinements), f"A component reference was not supplied in {key}.")
        for turn_id, addition in amended:
            changed = addition.get("result") or {}
            proof = (physical_by_id.get(changed.get("revisionId")) or {}).get("refinement") or {}
            check(proof.get("turnId") == turn_id and proof.get("index") == addition["index"] and
                  changed.get("scope") and proof.get("scope") == changed["scope"], f"Missing scoped component edit in {key}.")
        if case.get("frozenProjection"):
            projected = physical.get("photo") or {}
            measured = construction_ok(projected) if construction_mode else photo_ok(projected)
            check(measured and projected.get("sourceSha256") in hashes and hex_hash(case.get("frozenProjectionSha256")) and
                  projected.get("fixtureSha256") == case["frozenProjectionSha256"],
                  f"Source projection differs for {key}.")
            if case.get("finishScan"):
                finish = projected.get("finish") or {}
                expected_lines = [(axis, point) for axis in ("x", "y") for point in case["finishScan"][axis]]
                lines = finish.get("lines") or []
                check(finish.get("pass") is True and finish.get("sourceSha256") == projected["sourceSha256"]
                      and finish.get("glbSha256") == physical.get("glbSha256")
                      and len(finish.get("palette") or []) == len(case["finishScan"]["swatches"])
                      and [(line.get("axis"), line.get("cross")) for line in lines] == expected_lines
                      and all(line.get("pass") is True and fraction(line.get("boundaryFraction"), 0, .01) for line in lines),
                      f"Visible material bands do not match the source drawing for {key}.")
        declared_regions = "visibleProofRegions" in case
        check(not declared_regions or case.get("visibleProof"), f"Missing signed visible regions for {key}.")
        if case.get("visibleProof"):
            visible = physical.get("visible") or {}
            kind = visible.get("kind")
            if kind == "multi-region" or declared_regions:
                measures = regions_ok(visible, case.get("visibleProofRegions"), hashes)
            elif construction_mode:
                measures = construction_ok(visible)
            else:
                measures = (fraction(visible.get("maxHorizontal"), 0, .01) and fraction(visible.get("maxVertical"), 0, .01)
                            if kind == "partition" else photo_ok(visible))
            if kind == "rounded-drawers":
                measures = measures and (visible.get("grip") or {}).get("pass") is True
            if kind == "seated-cabinet":
                measures = measures and fraction(visible.get("maxHookFraction"), 0, .01)
            check(visible.get("pass") is True and measures and visible.get("sourceSha256") in hashes and
                  hex_hash(case.get("visibleProofSha256")) and visible.get("fixtureSha256") == case["visibleProofSha256"] and
                  visible.get("b3dSha256") == physical.get("b3dSha256") and visible.get("glbSha256") == physical.get("glbSha256"),
                  f"The independent visible-feature audit failed for {key}.")
        check(mullions_ok(case, physical, hashes), f"The engineering and optical mullion datums differ for {key}.")
        artifacts = run.get("artifacts") or {}
        if case.get("nativeMaterials"):
            package = physical.get("materialPackage") or {}
            check(hex_hash(package.get("sha256")) and package.get("revisionId") == build.get("revisionId")
                  and package.get("modelSha256") == physical.get("b3dSha256")
                  and package.get("assignedParts") == physical.get("parts")
                  and {field: package.get(field) for field in ("revisionId", "bytes", "sha256")} == run.get("materialPackage"),
                  f"Native appearance package does not match {key}.")
        if case.get("shelfProof"):
            shelf = physical.get("shelf") or {}
            check(shelf.get("pass") is True and shelf.get("sourceSha256") in hashes and
                  shelf.get("fixtureSha256") == case.get("shelfProofSha256") and hex_hash(case.get("shelfProofSha256")) and
                  shelf.get("perRow") == shelf.get("expectedRows") and shelf.get("expectedRows") and
                  fraction(shelf.get("maxBoundaryFraction"), 0, .01),
                  f"Shelf rows, dividers or visible positions differ for {key}.")
        if case.get("stereoProof"):
            stereo = physical.get("stereo") or {}
            views = stereo.get("views") or []
            check(stereo.get("pass") is True and (stereo.get("report") or {}).get("physical") is True
                  and hex_hash(case.get("stereoProofSha256")) and stereo.get("fixtureSha256") == case["stereoProofSha256"]
                  and stereo.get("nativeSha256") == physical.get("b3dSha256") and stereo.get("glbSha256") == physical.get("glbSha256")
                  and len(views) >= 2 and len(set(v.get("sourceSha256") for v in views)) == len(views)
                  and all(v.get("pass") is True and v.get("sourceSha256") in hashes and
                          (construction_ok(v) if construction_mode else photo_ok(v.get("contour") or {})) for v in views),
                  f"The physical assembly does not match all registered source views for {key}.")
        if case.get("compoundProof"):
            proof = physical.get("compound") or {}
            check(construction_mode and proof.get("policy") == "construction" and proof.get("pass") is True and
                  (proof.get("physical") or {}).get("pass") is True and hex_hash(case.get("compoundProofSha256")) and
                  proof.get("fixtureSha256") == case["compoundProofSha256"], f"The exported compound assembly does not match the frozen references for {key}.")
            if case.get("compoundConstruction"):
                expected_checks = [{"id": item["id"], "type": item["type"], "pass": True}
                                   for item in case["compoundConstruction"]]
                measured_checks = proof.get("constructionChecks")
                check(isinstance(measured_checks, list) and all(isinstance(item, dict) for item in measured_checks) and
                      [{field: item.get(field) for field in ("id", "type", "pass")} for item in measured_checks] == expected_checks,
                      f"The native assembly lacks the signed component checks for {key}.")
        b3d, glb = artifacts.get("b3d") or {}, artifacts.get("glb") or {}
        check(physical and build.get("status") == "ready" and build.get("sha256") == b3d.get("sha256") and
              glb.get("sha256") == physical.get("glbSha256") and type(glb.get("standardErrors")) is int and glb["standardErrors"] == 0 and
              b3d.get("parts") == glb.get("parts") == physical.get("parts") and
              (physical.get("measured") or {}).get("checks") and physical["measured"] == run.get("measured"),
              f"No verified GLB/B3D and dimensions for {key}.")
        if case.get("visionRequired", True):
            check(any((proven_max_observation(call) if timed else isinstance(call, dict) and call.get("providerId") == "opencode-go"
                      and call.get("model") == "glm-5.3-flash" and call.get("status") == "completed" and call.get("operation"))
                      for turn in turns[:count] for call in turn.get("calls", [])), f"No real vision observation for {key}.")
        previous_hash = build["sha256"]
        for edit, turn in zip(case.get("edits", []), turns[count:]):
            proof = physical_by_id.get(turn.get("revisionId"), {})
            scope = proof.get("scope") or {}
            changed = (scope.get("altered"), scope.get("added", 0))
            check(turn.get("status") == "ready" and all(type(value) is int and value >= 0 for value in changed) and sum(changed) > 0 and
                  proof.get("edit") == turn.get("edit") and (proof.get("edit") or {}).get("checks") and scope == turn.get("scope") and
                  turn.get("sha256") != previous_hash,
                  f"A scoped edit was not independently verified for {key}.")
            previous_hash = turn["sha256"]
            if edit.get("local"):
                check(turn.get("calls") == [] and 0 < turn.get("ms", 0) <= LOCAL_EDIT_LIMIT_MS, f"Slow local edit for {key}.")
        if case.get("openDrawers"):
            opened = run.get("individuallyOpened")
            check(isinstance(opened, list) and len(opened) == 2 and
                  all(isinstance(part, str) and part.strip() for part in opened) and len(set(opened)) == 2,
                  f"The individual drawer controls failed for {key}.")
        active = sum(t["ms"] for t in turns[:count])
        check(active == run.get("activeMs") and active > 0, f"Missing active-time measurements for {key}.")
        application = active
        if timed:
            timing = verified_build_timings(turns[:count], key)
            check(all(timing_count(run.get(field)) and run[field] == value for field, value in timing.items()),
                  f"The construction timing summary does not match the verified turns for {key}.")
            measured_timings.append(timing)
            application = timing["applicationMs"]
        case_limit = case.get("maxBuildMs")
        if case_limit is not None:
            check(type(case_limit) is int and application < case_limit, f"The configured build time was exceeded for {key}.")
        times.append(application)
    if timed:
        timing = build_time_percentiles(measured_timings)
        outcomes = ref.get("outcomes") or {}
        check(outcomes.get("timing") == timing and all(outcomes.get(key) == value for key, value in timing["active"].items()),
              "The reported browser percentiles differ from the verified construction timings.")
    times.sort()
    check(times[(len(times)-1)//2] <= REFERENCE_TIME_TARGETS["medianMs"] and
          times[(95*len(times)+99)//100-1] <= REFERENCE_TIME_TARGETS["p95Ms"],
          "The reference furniture corpus exceeded its median or 95th percentile.")


class Runtime:
    def __init__(self, root, drain_seconds, *, staging=False):
        self.root = root
        self.drain_seconds = drain_seconds
        self.staging = staging
        self.file = root / "state/release.env"
        project = "pero-cad-staging" if staging else "pero-cad"
        compose = ["docker", "compose", "--project-name", project]
        self.database = [*compose, "-f", "db.compose.yaml"]
        self.compose = [
            *compose, "--env-file", str(self.file),
            "-f", "db.compose.yaml", "-f", "compose.yaml",
        ]
        if staging:
            self.compose.extend(("-f", "staging.compose.yaml"))
        self.env = os.environ.copy()
        for name in ("CAD_WEB_IMAGE", "CAD_OPENCODE_IMAGE", "COMPOSE_FILE", "COMPOSE_ENV_FILES", "COMPOSE_PROJECT_NAME"):
            self.env.pop(name, None)

    def execute(self, args, label, timeout=120, data=None, optional=False):
        try:
            result = subprocess.run(args, cwd=self.root, env=self.env, input=data, text=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            raise ReleaseError(f"{label} could not finish.") from None
        if result.returncode and not optional:
            raise ReleaseError(f"{label} failed (exit {result.returncode}).")
        return None if result.returncode else result.stdout.strip()

    def pg(self, sql):
        args = [*self.database, "exec", "-T", "postgres", "sh", "-ec",
                'exec psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"']
        return self.execute(args, "PostgreSQL release gate", timeout=25, data=sql)

    def gate(self, paused):
        word = "true" if paused else "false"
        result = self.pg("SET lock_timeout='12s'; UPDATE web_release_gate "
                         f"SET paused={word} WHERE singleton=true RETURNING paused;\n")
        check(result == ("t" if paused else "f"), "Apply migration 008 and initialize the singleton release gate.")
        if not paused:
            (self.root / "verification/owner-retry.json").unlink(missing_ok=True)

    def active_turns(self):
        rows = self.pg(ACTIVE + "\n")
        check(rows is not None and rows.isdecimal(), "Invalid active turn count.")
        return int(rows)

    def gate_when_idle(self):
        result = self.pg(CLAIM_IDLE)
        check(result in ("claimed", "busy"), "Apply migration 008 and initialize the singleton release gate.")
        return result == "claimed"

    def drain(self):
        deadline = monotonic() + self.drain_seconds
        while True:
            if self.active_turns() == 0:
                return
            if monotonic() >= deadline:
                raise ReleaseError("Queued or running turns did not drain. Workers were left running.")
            sleep(3)

    def images(self, release, pull=True):
        record(release, staging=self.staging)
        for name in ("web", "opencode"):
            ref = release[name]
            if pull:
                self.execute(["docker", "pull", "--platform", PLATFORM, ref], f"Pull pinned {name}", timeout=900)
            raw = self.execute(["docker", "image", "inspect", ref], f"Inspect pinned {name}", optional=not pull)
            if raw is None:
                self.execute(["docker", "pull", "--platform", PLATFORM, ref], f"Recover pinned {name}", timeout=900)
                raw = self.execute(["docker", "image", "inspect", ref], f"Inspect recovered {name}")
            image, = json.loads(raw)
            check(ref in (image.get("RepoDigests") or []) and f'{image.get("Os")}/{image.get("Architecture")}' == PLATFORM,
                  f"The local {name} image does not match the pinned linux/amd64 digest.")
            labels = image.get("Config", {}).get("Labels") or {}
            check((labels.get("org.opencontainers.image.source") or "").lower() == SOURCE, f"Unexpected {name} source.")
            if name == "web":
                check(labels.get("org.opencontainers.image.revision") == release["revision"], "Unexpected web build revision.")
            else:
                check(labels.get("io.pero.cad.opencode-inputs") == release["opencodeInputs"], "Unexpected OpenCode build inputs.")

    def preflight(self):
        check_script = Path(__file__).with_name("check-provider.mjs")
        check(check_script.is_file(), "The candidate provider preflight script is missing.")
        self.execute([*self.compose, "exec", "-T", "web", "node", "--input-type=module"],
                     "OpenCode Go preflight in the candidate web container", timeout=80,
                     data=check_script.read_text())

    def install(self, release):
        record(release, staging=self.staging)
        atomic(self.file, f'CAD_WEB_IMAGE={release["web"]}\nCAD_OPENCODE_IMAGE={release["opencode"]}\n'.encode())
        self.execute([*self.compose, "up", "-d", "--wait", "--wait-timeout", "120", "--no-build", "--pull", "never"],
                     "Start and health-check the pinned pair", timeout=180)
        self.running_pair(release)

    def running_pair(self, release):
        running = {}
        for name in ("web", "opencode"):
            ids = self.execute([*self.compose, "ps", "-q", name], f"Identify running {name}").splitlines()
            check(len(ids) == 1 and CONTAINER_ID.fullmatch(ids[0]), f"Expected one running {name} container.")
            installed = self.execute(["docker", "inspect", "--format", "{{.Config.Image}}", ids[0]], f"Check running {name}")
            check(installed == release[name], f"The running {name} container has a different image.")
            running[name] = ids[0]
        return running

    def stop_first_candidate(self, release):
        if not self.file.exists():
            return
        for name in ("web", "opencode"):
            ids = self.execute([*self.compose, "ps", "-q", name], f"Identify first-release {name}").splitlines()
            for container in ids:
                check(CONTAINER_ID.fullmatch(container), "Unexpected container identifier.")
                ref = self.execute(["docker", "inspect", "--format", "{{.Config.Image}}", container], "Check candidate container")
                if ref == release[name]:
                    self.execute(["docker", "stop", container], f"Stop rejected {name} container")

    def stop_qa(self, report):
        output = Path(report).parent
        check(output.parent == self.root / "state/acceptance" and re.fullmatch(r"[a-f0-9]{12}-[a-f0-9]{10}", output.name),
              "Unexpected release acceptance directory.")
        name = "pero-cad-release-qa-" + output.name
        existing = self.execute(["docker", "container", "inspect", name], "Find the interrupted QA container", optional=True)
        if existing:
            self.execute(["docker", "rm", "-f", name], "Remove the interrupted QA container")

    def accept(self, release, mode, output):
        script = Path(__file__).with_name("accept-release.sh")
        manifest_bytes = (self.root / "state/reference-suite/manifest.json").read_bytes()
        inventory_file = self.root / "state/reference-inventory.json"
        previous = json.loads(inventory_file.read_text()) if inventory_file.exists() else {}
        inventory = reference_inventory(manifest_bytes, previous)
        output.mkdir(parents=True, mode=0o700, exist_ok=False)
        self.execute(["bash", str(script), str(self.root), release["web"], mode, str(output)],
                     "Browser release acceptance", timeout=None)
        summary = json.loads((output / "acceptance.json").read_text())
        verify_acceptance(summary, release, mode, require_current=True)
        verify_reference_suite(summary, manifest_bytes, json.loads((output / "geometry.json").read_text()))
        atomic_json(inventory_file, inventory)


class Watcher:
    def __init__(self, root, registry, runtime):
        self.root, self.registry, self.runtime = root, registry, runtime
        self.path = root / "state/watch.json"
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {"schema": 1}
        check(self.state.get("schema") == 1, "Unknown release watcher state format.")
        for key in ("accepted", "previous", "latest"):
            if self.state.get(key):
                record(self.state[key])
        self.retention_snapshot = root / "verification" / RETENTION_SNAPSHOT

    def save(self):
        atomic_json(self.path, self.state)

    def production_history(self):
        current = [self.state[key]["manifestDigest"] for key in ("accepted", "previous") if self.state.get(key)]
        history = self.state.get("acceptedHistory")
        if history is None and "acceptedHistory" not in self.state:
            history = list(dict.fromkeys(current))
            self.state["acceptedHistory"] = history
            self.save()
        check(isinstance(history, list) and len(history) <= 3 and
              all(isinstance(digest, str) and DIGEST.fullmatch(digest) for digest in history) and
              len(set(history)) == len(history) and all(digest in history for digest in current),
              "Invalid production release history.")
        return history

    def publish_retention_snapshot(self):
        history = self.production_history()
        if not history or not self.state.get("accepted") or not self.retention_snapshot.parent.is_dir():
            return
        fingerprints = [hashlib.sha256(RETENTION_FINGERPRINT_DOMAIN + digest.encode("ascii")).hexdigest()
                        for digest in history]
        atomic_json(self.retention_snapshot, {"version": 1, "fingerprints": fingerprints}, mode=0o644)

    def failed(self, transaction, reason):
        self.state["failed"] = {
            "manifestDigest": transaction["release"]["manifestDigest"],
            "fingerprint": transaction["fingerprint"],
            "referenceManifestSha256": transaction.get("referenceManifestSha256"),
            "mode": transaction["mode"],
            "reason": reason,
            "report": transaction.get("report"),
            "at": now(),
        }
        self.save()

    def recover(self):
        transaction = self.state.get("transaction")
        if not transaction:
            return
        target = record(transaction["release"])
        phase = transaction["phase"]
        check(phase in ("reserving", "draining", "installing", "testing", "opening"), "Unknown interrupted release phase.")
        if phase in ("reserving", "opening"):
            # Reservation can commit just before the next phase is recorded.
            # Opening instead follows an already recorded acceptance.
            self.runtime.gate(False)
        else:
            if not self.state.get("failed") or self.state["failed"]["manifestDigest"] != target["manifestDigest"]:
                self.failed(transaction, "Release was interrupted before acceptance.")
            if phase in ("installing", "testing"):
                self.runtime.gate(True)
                if phase == "testing":
                    self.runtime.stop_qa(transaction["report"])
                self.runtime.drain()
                previous = self.state.get("accepted")
                if previous:
                    self.runtime.images(previous, pull=False)
                    self.runtime.install(previous)
                else:
                    self.runtime.stop_first_candidate(target)
            self.runtime.gate(False)
        self.state.pop("transaction")
        self.save()

    def run(self, force_retry=False, full=False):
        # A retention audit that already read this file still protects its stable pointer.
        # Withdraw the snapshot BEFORE looking at that pointer so a concurrent test of an
        # older candidate cannot be mistaken for a finalized acceptance window.
        try:
            self.retention_snapshot.unlink()
        except FileNotFoundError:
            pass
        else:
            sync_directory(self.retention_snapshot.parent)
        self.production_history()
        try:
            return self.run_release(force_retry, full)
        finally:
            if not self.state.get("transaction"):
                try:
                    self.publish_retention_snapshot()
                except OSError:
                    print("Production release retention snapshot is unavailable.", flush=True)

    def run_release(self, force_retry=False, full=False):
        if self.state.get("transaction"):
            self.recover()
            return "Recovered the prior release transaction."
        candidate = self.registry.stable(self.state.get("latest"))
        if candidate != self.state.get("latest"):
            self.state["latest"] = candidate
            self.save()
        config = fingerprint(self.root, candidate["opencodeInputs"])
        accepted = self.state.get("accepted")
        manifest_path = self.root / "state/reference-suite/manifest.json"
        corpus = hashlib.sha256(manifest_path.read_bytes()).hexdigest() if manifest_path.is_file() else None
        credentials_changed = not accepted or accepted.get("fingerprint") != config
        same = accepted and accepted["manifestDigest"] == candidate["manifestDigest"]
        # Upgrade a legacy installation with no stored corpus on its next actual deployment.
        # Swapping in the new operator alone must not put the old release into maintenance.
        prior_corpus = accepted and accepted.get("referenceManifestSha256")
        corpus_changed = accepted and prior_corpus != corpus and (prior_corpus is not None or not same)
        if same and not credentials_changed and not corpus_changed and not full and not force_retry:
            return "The stable release is already accepted."
        failed = self.state.get("failed", {})
        if not force_retry and failed.get("manifestDigest") == candidate["manifestDigest"] and failed.get("fingerprint") == config:
            return "The candidate was rejected. Use --force-retry after resolving the cause."
        if accepted and self.runtime.active_turns():
            return DEFERRED
        mode = "public" if full or credentials_changed or corpus_changed else "mini"
        output = self.root / "state/acceptance" / (candidate["manifestDigest"][7:19] + "-" + secrets.token_hex(5))
        transaction = {"release": candidate, "fingerprint": config, "mode": mode, "phase": "draining",
                       "referenceManifestSha256": corpus,
                       "report": str(output / "acceptance.json"), "startedAt": now()}
        try:
            self.runtime.images(candidate)
            if accepted:
                transaction["phase"] = "reserving"
            self.state["transaction"] = transaction
            self.save()
            if accepted:
                if not self.runtime.gate_when_idle():
                    self.state.pop("transaction")
                    self.save()
                    return DEFERRED
                transaction["phase"] = "draining"
                self.save()
            else:
                self.runtime.gate(True)
            self.runtime.drain()
            transaction["phase"] = "installing"
            self.save()
            self.runtime.install(candidate)
            self.runtime.preflight()
            transaction["phase"] = "testing"
            self.save()
            self.runtime.accept(candidate, mode, output)
            check(fingerprint(self.root, candidate["opencodeInputs"]) == config,
                  "Provider configuration changed during acceptance.")
            if corpus is not None:
                check(hashlib.sha256(manifest_path.read_bytes()).hexdigest() == corpus, "Reference corpus changed during acceptance.")
        except (ReleaseError, OSError, ValueError, KeyError, TypeError) as error:
            detail = str(error) if isinstance(error, ReleaseError) else "Release metadata or an output file is invalid."
            if transaction["phase"] != "reserving":
                self.failed(transaction, detail)
            if self.state.get("transaction"):
                self.recover()
            raise ReleaseError(detail) from None
        if accepted and accepted["manifestDigest"] != candidate["manifestDigest"]:
            self.state["previous"] = accepted
        digest = candidate["manifestDigest"]
        self.state["acceptedHistory"] = [digest, *(prior for prior in self.state["acceptedHistory"] if prior != digest)][:3]
        self.state["accepted"] = {**candidate, "fingerprint": config, "referenceManifestSha256": corpus,
                                  "mode": mode, "at": now(), "report": transaction["report"]}
        self.state.pop("failed", None)
        transaction["phase"] = "opening"
        self.save()
        self.recover()
        return f"Accepted {candidate['revision']} using {mode} browser QA."


@contextmanager
def lock(path):
    import fcntl
    with path.open("a") as stream:
        try:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            yield True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("/opt/pero-cad"))
    parser.add_argument("--docker-auth", type=Path, default=Path("/root/.docker/config.json"))
    parser.add_argument("--drain-seconds", type=int, default=1800)
    parser.add_argument("--force-retry", action="store_true")
    parser.add_argument("--full", action="store_true")
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args()
    try:
        root = args.root.resolve(strict=True)
        check(args.drain_seconds > 0, "Drain time must be positive.")
        state = root / "state"
        state.mkdir(mode=0o700, exist_ok=True)
        registry = Registry(args.docker_auth)
        runtime = Runtime(root, args.drain_seconds)
        if args.status:
            info = Watcher(root, registry, runtime).state
            for key in ("accepted", "previous", "failed", "transaction"):
                if isinstance(info.get(key), dict):
                    info[key].pop("fingerprint", None)
            print(json.dumps(info, indent=2, ensure_ascii=False))
            return 0
        with lock(state / "watch.lock") as locked:
            if not locked:
                print("Another release check is running.")
                return 0
            print(Watcher(root, registry, runtime).run(args.force_retry, args.full), flush=True)
            return 0
    except ReleaseError as error:
        print(str(error), flush=True)
    except (OSError, ValueError, KeyError, TypeError):
        print("The release configuration, registry response, or state is invalid.", flush=True)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
