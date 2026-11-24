#!/usr/bin/env python3
"""One-time removal of the two Actions archives duplicated in verified GHCR releases."""

from dataclasses import dataclass
import json
import os
import subprocess

from registry import (
    OPENCODE, RELEASE, WEB, REPOSITORY, check, github, read_release, registry_ref, remote_image_labels,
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
    web_digest: str
    release_digest: str

    @property
    def name(self):
        return f"verified-web-{self.revision}"


LEGACY = (
    LegacyArchive(
        revision="bcacb0e37c582fb274559a7f8bc2b4246e4de77d", run=45463228440, artifact=14954041956,
        zip_digest="sha256:3a48c3972a2a95b7f8334dc1deefccc6fbc839c8367ba4dd0b07fbf19471e078",
        browser=138691174869, publisher=138694909778,
        web_digest="sha256:171ded2430c3ae01fb0fd48cb86d3493b80ec2165262b03bd67c25fc6df7c418",
        release_digest="sha256:1409e0b23563ff7009c93bb44c54f1112e8e1c6476f4f10207861382d866e80e",
    ),
    LegacyArchive(
        revision="f56ac6aac95d13e0b52d66b83d66e77fb6b61c65", run=45465867114, artifact=14954098538,
        zip_digest="sha256:da0cc8dfd2aa95cef471ea5401951d999a6f31f7e89e7f1a98f28d4d23e08cdd",
        browser=138700478925, publisher=138703346529,
        web_digest="sha256:de8cbb2578bcb6f0357a3447f6c10ba19fbbf96fc728d8858b723cf25c809a10",
        release_digest="sha256:71ef23a95b67b9a1900fbb4a4dc6d2e9c7a5a928f66329db8820e48401e93124",
    ),
)
API = f"repos/{REPOSITORY}/actions"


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


def verify_job(run, job_id, name, steps):
    job = metadata(f"jobs/{job_id}")
    check(job["run_id"] == run and job["name"] == name and successful(job), f"Historical job {job_id} was not successful")
    for step_name in steps:
        check(any(step["name"] == step_name and successful(step) for step in job["steps"]),
              f"Historical job {job_id} lacks a successful {step_name!r} step")


def published_copy(entry):
    run = metadata(f"runs/{entry.run}")
    check(run["head_sha"] == entry.revision and run["head_branch"] == "main" and
          run["event"] == "push" and run["path"] == ".github/workflows/ci.yml" and successful(run),
          f"Run {entry.run} was not a successful main push for the pinned revision")
    verify_job(
        entry.run, entry.browser, "Browser acceptance on the web image",
        ("Exercise two distinct reference images in the actual browser",
         "Preserve the tested archive for the trusted publish job"),
    )
    verify_job(
        entry.run, entry.publisher, "Publish the verified OCI pair",
        ("Retrieve the browser-tested archive", "Publish immutable objects and advance stable"),
    )
    # The pinned digests were read from the exact browser and publisher consoles.
    # Runtime job credentials can read historical metadata. Console downloads use
    # a separate signed redirect and failed under the migration job credential.
    web_ref = registry_ref(WEB, entry.web_digest)
    tag = f"sha-{entry.revision}"
    check(resolve(RELEASE, tag) == entry.release_digest, f"Immutable release changed for {entry.revision}")
    release = read_release(entry.release_digest)
    check(release["revision"] == entry.revision and release["web"] == web_ref,
          f"GHCR release does not reference the browser image for {entry.revision}")
    check(resolve(WEB, tag) == entry.web_digest, f"Immutable web tag changed for {entry.revision}")
    remote_image_labels(WEB, entry.web_digest, revision=entry.revision)
    opencode_digest = release["opencode"].split("@", 1)[1]
    check(resolve(OPENCODE, opencode_digest) == opencode_digest, "OpenCode image is unavailable")
    return entry.web_digest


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
    check(os.environ.get("GITHUB_EVENT_NAME") == "push",
          "Legacy Actions archive cleanup requires a trusted main push")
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
