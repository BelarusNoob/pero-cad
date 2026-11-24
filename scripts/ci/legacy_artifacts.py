#!/usr/bin/env python3
"""One-time removal of the two Actions archives duplicated in verified GHCR releases."""

from dataclasses import dataclass
import json
import os
import re
import subprocess

from registry import (
    OPENCODE, REGISTRY, RELEASE, WEB, REPOSITORY, check, github, read_release, registry_ref, remote_image_labels,
    require_trusted_ref, resolve,
)


@dataclass(frozen=True)
class LegacyArchive:
    revision: str
    run: int
    artifact: int
    zip_digest: str
    browser: int
    publisher: int

    @property
    def name(self):
        return f"verified-web-{self.revision}"


LEGACY = (
    LegacyArchive("bcacb0e37c582fb274559a7f8bc2b4246e4de77d", 45463228440, 14954041956,
                  "sha256:3a48c3972a2a95b7f8334dc1deefccc6fbc839c8367ba4dd0b07fbf19471e078",
                  138691174869, 138694909778),
    LegacyArchive("f56ac6aac95d13e0b52d66b83d66e77fb6b61c65", 45465867114, 14954098538,
                  "sha256:da0cc8dfd2aa95cef471ea5401951d999a6f31f7e89e7f1a98f28d4d23e08cdd",
                  138700478925, 138703346529),
)
API = f"repos/{REPOSITORY}/actions"
DIGEST_PATTERN = r"sha256:[0-9a-f]{64}"


def metadata(path):
    return json.loads(github(f"{API}/{path}"))


def original_artifact(entry):
    payload = metadata(f"runs/{entry.run}/artifacts?per_page=100&name={entry.name}")
    artifacts = payload["artifacts"]
    check(isinstance(artifacts, list) and payload["total_count"] <= len(artifacts),
          f"Incomplete Actions artifact inventory for run {entry.run}")
    matches = [artifact for artifact in artifacts if artifact.get("name") == entry.name]
    if not matches:
        return None
    check(len(matches) == 1, f"Ambiguous artifact name in historical run {entry.run}")
    artifact = matches[0]
    check(artifact["id"] == entry.artifact and artifact.get("digest") == entry.zip_digest,
          f"Actions artifact identity changed for run {entry.run}")
    check(type(artifact["size_in_bytes"]) is int and artifact["size_in_bytes"] > 0, "Invalid Actions artifact size")
    return artifact


def successful(resource):
    return resource.get("status") == "completed" and resource.get("conclusion") == "success"


def job_log(run, job_id, name, steps):
    job = metadata(f"jobs/{job_id}")
    check(job["run_id"] == run and job["name"] == name and successful(job), f"Historical job {job_id} was not successful")
    for step_name in steps:
        check(any(step["name"] == step_name and successful(step) for step in job["steps"]),
              f"Historical job {job_id} lacks a successful {step_name!r} step")
    try:
        return github(f"{API}/jobs/{job_id}/logs").decode(errors="replace")
    except RuntimeError:
        raise ValueError(f"Cannot obtain proof from historical job {job_id} logs") from None


def unique_digest(text, expression, description):
    digests = set(re.findall(expression, text, re.MULTILINE))
    check(len(digests) == 1, f"Missing or ambiguous {description} in historical logs")
    return digests.pop()


def published_copy(entry):
    run = metadata(f"runs/{entry.run}")
    check(run["head_sha"] == entry.revision and run["head_branch"] == "main" and
          run["event"] == "push" and run["path"] == ".github/workflows/ci.yml" and successful(run),
          f"Run {entry.run} was not a successful main push for the pinned revision")
    browser = job_log(
        entry.run, entry.browser, "Browser acceptance on the web image",
        ("Exercise two distinct reference images in the actual browser",
         "Preserve the tested archive for the trusted publish job"),
    )
    check("case-01 passed" in browser and "case-02 passed" in browser,
          f"Historical browser evidence is incomplete for run {entry.run}")
    web_digest = unique_digest(browser, r"\bdigest=(" + DIGEST_PATTERN + r")\s*$", "browser web digest")
    publisher = job_log(
        entry.run, entry.publisher, "Publish the verified OCI pair",
        ("Retrieve the browser-tested archive", "Publish immutable objects and advance stable"),
    )
    check(f"## Release {entry.revision}" in publisher, f"Historical publisher did not promote {entry.revision}")
    web_ref = registry_ref(WEB, web_digest)
    check(web_ref in publisher, f"Published and browser web digests differ for run {entry.run}")
    release_digest = unique_digest(
        publisher, re.escape(f"{REGISTRY}/{RELEASE}@") + "(" + DIGEST_PATTERN + ")", "published release digest",
    )
    tag = f"sha-{entry.revision}"
    check(resolve(RELEASE, tag) == release_digest, f"Immutable release changed for {entry.revision}")
    release = read_release(release_digest)
    check(release["revision"] == entry.revision and release["web"] == web_ref,
          f"GHCR release does not reference the browser image for {entry.revision}")
    check(resolve(WEB, tag) == web_digest, f"Immutable web tag changed for {entry.revision}")
    remote_image_labels(WEB, web_digest, revision=entry.revision)
    opencode_digest = release["opencode"].split("@", 1)[1]
    check(resolve(OPENCODE, opencode_digest) == opencode_digest, "OpenCode image is unavailable")
    return web_digest


def remove_copy(entry):
    artifact = original_artifact(entry)
    if artifact is None:
        print(f"Artifact {entry.artifact} for run {entry.run} is already absent.")
        return
    digest = published_copy(entry)
    current = original_artifact(entry)
    if current is None:
        print(f"Artifact {entry.artifact} expired during the audit.")
        return
    check(current == artifact, f"Artifact {entry.artifact} changed during the audit")
    github("--method", "DELETE", f"{API}/artifacts/{entry.artifact}")
    print(f"Deleted artifact {entry.artifact} ({artifact['size_in_bytes']} bytes) after GHCR verified {digest}.")


def main():
    require_trusted_ref()
    check(os.environ.get("GITHUB_EVENT_NAME") in ("push", "workflow_dispatch"),
          "Legacy Actions archive cleanup requires the trusted cutover or an explicit dispatch")
    failures = []
    for entry in LEGACY:
        try:
            remove_copy(entry)
        except (KeyError, OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            failures.append(f"Preserved artifact {entry.artifact}: {error}")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()
