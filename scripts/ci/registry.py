#!/usr/bin/env python3
"""Verify an OCI build, then publish or retain accepted paired CAD releases."""

import argparse
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import hashlib
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory
from time import sleep
from typing import NamedTuple
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


OWNER = "BelarusNoob"
REPOSITORY = f"{OWNER}/pero-cad"
SOURCE = f"https://github.com/{REPOSITORY}"
REGISTRY = f"ghcr.io/{OWNER.lower()}"
WEB = "pero-cad-web"
OPENCODE = "pero-cad-opencode"
RELEASE = "pero-cad-release"
CACHE = "pero-cad-buildcache"


class Channel(NamedTuple):
    branch: str
    web: str
    opencode: str
    release: str
    pointer: str


CHANNELS = {
    "production": Channel("main", WEB, OPENCODE, RELEASE, "stable"),
    "staging": Channel(
        "staging", "pero-cad-staging-web", "pero-cad-staging-opencode", "pero-cad-staging-release", "staging",
    ),
}

PLATFORM = "linux/amd64"
ARTIFACT_TYPE = "application/vnd.pero.cad.release.v1+json"
IMAGE_TYPE = "application/vnd.oci.image.manifest.v1+json"
DOCKER_IMAGE_TYPE = "application/vnd.docker.distribution.manifest.v2+json"
CONFIG_TYPES = {
    "application/vnd.oci.image.config.v1+json", "application/vnd.docker.container.image.v1+json",
}
BUILDKIT_CACHE_TYPE = "application/vnd.buildkit.cacheconfig.v0"
LOCAL_REGISTRY_IMAGE = (
    "registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373"
)
REVISION = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
RUN_NUMBER = re.compile(r"[1-9][0-9]*\Z")
RETENTION_FINGERPRINT = re.compile(r"[0-9a-f]{64}\Z")
RETENTION_FINGERPRINT_DOMAIN = b"pero-cad/production-retention/v1:"
PRODUCTION_RETENTION_URL = "https://cad.peromebel.by/api/web/release-retention.json"
PRODUCTION_RETENTION_MAX_AGE = timedelta(minutes=15)
STAGED_TAG = re.compile(r"ci-([0-9a-f]{40})-([1-9][0-9]*)-([1-9][0-9]*)\Z")
OPENCODE_INPUTS_LABEL = "io.pero.cad.opencode-inputs"
BUILD_INPUTS = (
    "infra/Dockerfile.opencode",
    "infra/Dockerfile.opencode.dockerignore",
    "infra/opencode-free.json",
    "infra/opencode/LICENSE",
    "infra/opencode/package-lock.json",
    "infra/opencode/package.json",
)


def check(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def registry_ref(package, tag_or_digest):
    separator = "@" if DIGEST.fullmatch(tag_or_digest) else ":"
    return f"{REGISTRY}/{package}{separator}{tag_or_digest}"


def command(*args, cwd=None, timeout=900, missing_manifest=None):
    result = subprocess.run(args, cwd=cwd, check=False, capture_output=True, timeout=timeout)
    if result.returncode:
        error = result.stderr.decode(errors="replace").strip()
        # ORAS reports a missing manifest as "<ref>: not found". Keep permission and
        # transport failures distinct from an absent build input.
        if missing_manifest and missing_manifest in error and (
            error.endswith(": not found") or "MANIFEST_UNKNOWN" in error or "NAME_UNKNOWN" in error
        ):
            return None
        raise RuntimeError(f"{' '.join(args)} failed: {error[-3000:]}")
    return result.stdout


def output(name, value):
    print(f"{name}={value}", flush=True)
    if path := os.environ.get("GITHUB_OUTPUT"):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(f"{name}={value}\n")


def annotate_summary(lines):
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write("\n".join(lines) + "\n")
    print("\n".join(lines), flush=True)


def run_oras(*args, cwd=None, missing_manifest=None):
    return command(
        "oras", *args, "--registry-config", os.environ["REGISTRY_AUTH_FILE"],
        cwd=cwd, missing_manifest=missing_manifest,
    )


def resolve(package, tag_or_digest, optional=False):
    ref = registry_ref(package, tag_or_digest)
    result = run_oras("resolve", ref, missing_manifest=ref if optional else None)
    if result is None:
        return None
    digest = result.decode().strip()
    check(DIGEST.fullmatch(digest), f"Invalid digest returned for {ref}")
    return digest


def descriptor_digest(descriptor):
    digest = descriptor.get("digest", "")
    check(isinstance(digest, str) and DIGEST.fullmatch(digest), "Invalid OCI descriptor digest")
    size = descriptor.get("size")
    check(type(size) is int and size >= 0, "Invalid OCI descriptor size")
    return digest


def inspect_archive(path):
    with tarfile.open(path, "r:*") as archive:
        def extract(name):
            member = archive.getmember(name)
            check(member.isfile() and member.size <= 1_000_000, f"Invalid OCI archive file {name}")
            with archive.extractfile(member) as stream:
                return stream.read()

        def blob(descriptor):
            digest = descriptor_digest(descriptor)
            raw = extract("blobs/sha256/" + digest.removeprefix("sha256:"))
            check(len(raw) == descriptor["size"] and sha256(raw) == digest, "OCI archive blob mismatch")
            return json.loads(raw)

        index = json.loads(extract("index.json"))
        descriptors = index["manifests"]
        check(len(descriptors) == 1, "Expected a single linux/amd64 image in the OCI archive")
        descriptor = descriptors[0]
        check(descriptor["mediaType"] == IMAGE_TYPE, "Expected an OCI image, without an index or attestations")
        manifest = blob(descriptor)
        check(manifest["mediaType"] == IMAGE_TYPE and not manifest.get("artifactType"), "Invalid OCI image manifest")
        config = blob(manifest["config"])
    return descriptor["digest"], manifest["config"]["digest"], config


def image_labels(config, revision=None, inputs=None):
    check(f"{config.get('os')}/{config.get('architecture')}" == PLATFORM, "Unexpected image platform")
    labels = config["config"]["Labels"]
    check(labels["org.opencontainers.image.source"] == SOURCE, "Unexpected image source repository")
    built_revision = labels.get("org.opencontainers.image.revision", "")
    check(REVISION.fullmatch(built_revision), "Missing immutable source revision on image")
    if revision is not None:
        check(built_revision == revision, "Image was built from another revision")
    if inputs is not None:
        check(labels.get(OPENCODE_INPUTS_LABEL) == inputs, "OpenCode build inputs do not match")
    return built_revision


def load_image(path, docker_tag, revision, inputs=None):
    digest, config_digest, config = inspect_archive(path)
    image_labels(config, revision, inputs)
    storage = json.loads(command("docker", "info", "--format", "{{json .DriverStatus}}"))
    if ["driver-type", "io.containerd.snapshotter.v1"] in (storage or []):
        # The containerd store can import the original OCI manifest directly.
        imported = command("docker", "load", "--input", path).decode()
        # Docker reports the config ID on older APIs and the manifest ID on newer ones.
        match = re.search(r"Loaded image ID: (sha256:[0-9a-f]{64})", imported)
        image_id = match.group(1) if match else digest
        check(image_id in (digest, config_digest), "Docker imported an unexpected image")
        command("docker", "tag", image_id, docker_tag)
        loaded = command("docker", "image", "inspect", "--format", "{{.Id}}", docker_tag).decode().strip()
        check(loaded in (digest, config_digest), "Smoke tests would run a different image than the OCI archive")
    else:
        # Legacy Docker stores pull the checked manifest through Distribution.
        pull_checked_image(path, docker_tag, digest)
    output("digest", digest)


def pull_checked_image(path, docker_tag, digest):
    container = command("docker", "run", "-d", "-p", "127.0.0.1::5000", LOCAL_REGISTRY_IMAGE).decode().strip()
    try:
        address = command("docker", "port", container, "5000/tcp").decode().strip()
        check(re.fullmatch(r"127\.0\.0\.1:[0-9]{1,5}", address), "Local OCI registry needs a loopback port")
        for _ in range(30):
            connection = HTTPConnection("127.0.0.1", int(address.split(":")[1]), timeout=1)
            try:
                connection.request("GET", "/v2/")
                if connection.getresponse().status == 200:
                    break
            except (OSError, HTTPException):
                pass
            finally:
                connection.close()
            sleep(0.5)
        else:
            raise RuntimeError("Local OCI registry did not become healthy")

        repository = address + "/pero/ci"
        command("skopeo", "copy", "--preserve-digests", "--dest-tls-verify=false",
                "oci-archive:" + path, "docker://" + repository + ":checked")
        reference = repository + "@" + digest
        command("docker", "pull", reference)
        command("docker", "tag", reference, docker_tag)
        digests = json.loads(command("docker", "image", "inspect", "--format", "{{json .RepoDigests}}", docker_tag))
        check(reference in digests, "Smoke tests would run a different digest than the OCI archive")
    finally:
        subprocess.run(["docker", "rm", "-fv", container], check=False, capture_output=True, timeout=30)


def sidecar_inputs():
    hasher = hashlib.sha256(PLATFORM.encode() + b"\0")
    for name in sorted(BUILD_INPUTS):
        contents = Path(name).read_bytes()
        hasher.update(name.encode() + b"\0" + hashlib.sha256(contents).digest())
    return "sha256:" + hasher.hexdigest()


def remote_image_labels(package, digest, revision=None, inputs=None):
    manifest = manifest_bytes(package, digest)
    check(manifest.get("mediaType") in (IMAGE_TYPE, DOCKER_IMAGE_TYPE) and not manifest.get("artifactType"),
          f"Invalid image manifest for {registry_ref(package, digest)}")
    config = manifest["config"]
    check(config.get("mediaType") in CONFIG_TYPES, "Unexpected image config media type")
    return image_labels(json.loads(read_blob(package, config, 1_000_000)), revision, inputs)


def probe_sidecar(revision, channel="production"):
    package = CHANNELS[channel].opencode
    inputs = sidecar_inputs()
    ref = inputs.replace("sha256:", "input-", 1)
    existing = resolve(package, ref, optional=True)
    if existing is None:
        # A prior run may have transferred the archive just before the input tag write failed.
        existing = resolve(package, f"sha-{revision}", optional=True)
    if existing is not None:
        remote_image_labels(package, existing, inputs=inputs)
    output("inputs", inputs)
    output("digest", existing or "")


def github(*args):
    return command("gh", "api", "-H", "Accept: application/vnd.github+json",
                   "-H", "X-GitHub-Api-Version: 2022-11-28", *args)


def head(channel="production"):
    branch = CHANNELS[channel].branch
    ref = json.loads(github(f"repos/{REPOSITORY}/git/ref/heads/{branch}"))
    revision = ref["object"]["sha"]
    check(REVISION.fullmatch(revision), f"GitHub returned an invalid {branch} HEAD")
    return revision


def require_trusted_ref(channel="production"):
    branch = CHANNELS[channel].branch
    check(os.environ.get("GITHUB_REPOSITORY", "").lower() == REPOSITORY.lower(),
          "Registry writes are restricted to the CAD repository")
    check(os.environ.get("GITHUB_REF") == f"refs/heads/{branch}",
          f"Registry writes are restricted to the {branch} branch")


def manifest_bytes(package, digest):
    ref = registry_ref(package, digest)
    with TemporaryDirectory(prefix="pero-manifest-") as directory:
        path = Path(directory) / "manifest.json"
        run_oras("manifest", "fetch", "--output", str(path), ref)
        raw = path.read_bytes()
    check(sha256(raw) == digest, f"Registry manifest verification failed for {ref}")
    manifest = json.loads(raw)
    check(isinstance(manifest, dict) and manifest.get("schemaVersion") == 2 and
          isinstance(manifest.get("layers"), list), f"Invalid manifest for {ref}")
    for layer in manifest["layers"]:
        descriptor_digest(layer)
    return manifest


def read_blob(package, descriptor, limit):
    digest = descriptor_digest(descriptor)
    check(descriptor["size"] <= limit, f"Unexpected blob size for {registry_ref(package, digest)}")
    with TemporaryDirectory(prefix="pero-registry-blob-") as directory:
        path = Path(directory) / "blob"
        run_oras("blob", "fetch", "--output", str(path), registry_ref(package, digest))
        raw = path.read_bytes()
    check(len(raw) == descriptor["size"] and sha256(raw) == digest, f"Registry blob digest mismatch for {package}")
    return raw


def read_release(digest, channel="production"):
    target = CHANNELS[channel]
    manifest = manifest_bytes(target.release, digest)
    check(manifest["mediaType"] == IMAGE_TYPE and manifest.get("artifactType") == ARTIFACT_TYPE,
          "Unknown release manifest format")
    layers = manifest["layers"]
    check(len(layers) == 1, "A release manifest must contain one JSON layer")
    layer = layers[0]
    check(layer["mediaType"] == "application/json" and layer["size"] <= 16_384,
          "Unexpected release layer type or size")
    check(layer.get("annotations", {}).get("org.opencontainers.image.title") == "release.json",
          "The release layer is not named release.json")
    data = json.loads(read_blob(target.release, layer, 16_384))
    check(isinstance(data, dict) and set(data) == {
        "schemaVersion", "revision", "platform", "web", "opencode", "opencodeInputs",
    }, "Invalid release payload fields")
    check(type(data.get("schemaVersion")) is int and data["schemaVersion"] == 1, "Unknown release schema")
    check(data["platform"] == PLATFORM, "Invalid release platform")
    check(isinstance(data["revision"], str) and REVISION.fullmatch(data["revision"]), "Invalid release revision")
    check(isinstance(data["opencodeInputs"], str) and DIGEST.fullmatch(data["opencodeInputs"]),
          "Invalid OpenCode inputs in release")
    for key, package in (("web", target.web), ("opencode", target.opencode)):
        prefix = f"{REGISTRY}/{package}@"
        ref = data[key]
        check(isinstance(ref, str) and ref.startswith(prefix) and DIGEST.fullmatch(ref.removeprefix(prefix)),
              f"Unexpected image reference in release: {key}")
    return data


def tag_immutable(package, digest, tag):
    previous = resolve(package, tag, optional=True)
    if previous is None:
        run_oras("tag", registry_ref(package, digest), tag)
    else:
        check(previous == digest, f"{registry_ref(package, tag)} already identifies another manifest")


def upload_image(path, package, tag, digest):
    previous = resolve(package, tag, optional=True)
    if previous is None:
        destination = "docker://" + registry_ref(package, tag)
        command(
            "skopeo", "copy", "--preserve-digests", "--dest-authfile", os.environ["REGISTRY_AUTH_FILE"],
            "oci-archive:" + path, destination,
        )
    else:
        check(previous == digest, f"Immutable image {registry_ref(package, tag)} conflicts with the verified build")
    check(resolve(package, tag) == digest, f"GHCR did not store the verified digest for {package}")


def require_release_run(revision, channel="production"):
    require_trusted_ref(channel)
    branch = CHANNELS[channel].branch
    check(os.environ.get("GITHUB_EVENT_NAME") == "push", f"Image publication requires a trusted {branch} push")
    check(REVISION.fullmatch(revision) and revision == os.environ.get("GITHUB_SHA"),
          "Image revision and workflow revision differ")


def stage_web(revision, archive, verified_digest, channel="production"):
    require_release_run(revision, channel)
    run, attempt = os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"]
    check(RUN_NUMBER.fullmatch(run) and RUN_NUMBER.fullmatch(attempt), "Invalid workflow run identity")
    digest, _, config = inspect_archive(archive)
    image_labels(config, revision)
    check(digest == verified_digest, "Web archive differs from the image accepted by browser CI")
    tag = f"ci-{revision}-{run}-{attempt}"
    upload_image(archive, CHANNELS[channel].web, tag, digest)
    output("tag", tag)


def verify_staged_web(revision, tag, digest, channel="production"):
    package = CHANNELS[channel].web
    match = STAGED_TAG.fullmatch(tag)
    check(match and match[1] == revision and match[2] == os.environ["GITHUB_RUN_ID"] and
          int(match[3]) <= int(os.environ["GITHUB_RUN_ATTEMPT"]), "Web staging tag does not belong to this workflow run")
    check(DIGEST.fullmatch(digest), "Missing browser-verified web digest")
    check(resolve(package, tag) == digest, "Staged web manifest differs from the image accepted by browser CI")
    remote_image_labels(package, digest, revision=revision)
    return digest


def publish(args):
    channel = getattr(args, "channel", "production")
    target = CHANNELS[channel]
    require_release_run(args.revision, channel)
    if head(channel) != args.revision:
        print(f"{target.branch} has advanced. No release was promoted.")
        return
    web_digest = verify_staged_web(args.revision, args.web_stage, args.web_digest, channel)
    inputs = sidecar_inputs()
    check(inputs == args.opencode_inputs, "OpenCode inputs changed during the workflow")
    if args.opencode_archive is not None:
        opencode_digest, _, config = inspect_archive(args.opencode_archive)
        image_labels(config, args.revision, inputs)
        check(opencode_digest == args.opencode_digest, "OpenCode archive differs from the tested image")
        upload_image(args.opencode_archive, target.opencode, f"sha-{args.revision}", opencode_digest)
    else:
        opencode_digest = args.opencode_digest
        check(DIGEST.fullmatch(opencode_digest), "Missing tested OpenCode digest")
        remote_image_labels(target.opencode, opencode_digest, inputs=inputs)
    tag_immutable(target.opencode, opencode_digest, inputs.replace("sha256:", "input-", 1))
    web_tag = f"sha-{args.revision}"
    tag_immutable(target.web, web_digest, web_tag)
    check(resolve(target.web, web_tag) == web_digest, "The immutable web tag did not preserve the tested digest")

    data = {
        "schemaVersion": 1, "revision": args.revision, "platform": PLATFORM,
        "web": registry_ref(target.web, web_digest), "opencode": registry_ref(target.opencode, opencode_digest),
        "opencodeInputs": inputs,
    }
    tag = f"sha-{args.revision}"
    digest = resolve(target.release, tag, optional=True)
    if digest is None:
        with TemporaryDirectory(prefix="pero-release-") as directory:
            Path(directory, "release.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            run_oras(
                "push", registry_ref(target.release, tag), "--artifact-type", ARTIFACT_TYPE,
                "--annotation", f"org.opencontainers.image.source={SOURCE}",
                "--annotation", f"org.opencontainers.image.revision={args.revision}",
                "release.json:application/json", cwd=directory,
            )
        digest = resolve(target.release, tag)
    check(read_release(digest, channel) == data, "The immutable release does not match the verified pair")
    for package, child in ((target.web, web_digest), (target.opencode, opencode_digest)):
        check(resolve(package, child) == child, f"The release image {package} is not readable")

    previous = resolve(target.release, target.pointer, optional=True)
    if previous == digest:
        print(f"The verified release {digest} is already tagged {target.pointer}.")
        return
    if previous is not None and channel == "production":
        stable_revision = read_release(previous)["revision"]
        check(resolve(target.release, f"sha-{stable_revision}") == previous, "Current stable lacks its immutable release tag")
        # This archive marker is added only to an artifact observed behind stable.
        # It distinguishes completed releases from staging artifacts during retention.
        tag_immutable(target.release, previous, f"promoted-{stable_revision}")
    if head(channel) != args.revision:
        print(f"{target.branch} has advanced. No release was promoted.")
        return

    annotate_summary([
        f"## Release {args.revision}",
        "",
        f"- Web {data['web']}",
        f"- OpenCode {data['opencode']}",
        f"- Release manifest {registry_ref(target.release, digest)}",
    ])
    run_oras("tag", registry_ref(target.release, digest), target.pointer)


def version_path(package):
    check(package in (RELEASE, WEB, OPENCODE, CACHE), "Unexpected package name")
    return f"users/{OWNER}/packages/container/{package}/versions"


def parse_version(version):
    version_id = version.get("id")
    digest = version.get("name", "")
    check(type(version_id) is int and version_id > 0 and DIGEST.fullmatch(digest), "Unexpected GHCR version metadata")
    metadata = version.get("metadata", {})
    check(metadata.get("package_type") == "container", "Unexpected GitHub Packages version type")
    tags = metadata["container"]["tags"]
    check(isinstance(tags, list) and all(isinstance(tag, str) and tag for tag in tags), "Invalid GHCR tags")
    created = datetime.fromisoformat(version["created_at"].replace("Z", "+00:00"))
    check(created.tzinfo is not None, "Package version timestamp has no timezone")
    return version_id, digest, tuple(sorted(tags)), created


def versions(package):
    pages = json.loads(github("--paginate", "--slurp", version_path(package) + "?state=active&per_page=100"))
    check(isinstance(pages, list) and all(isinstance(page, list) for page in pages),
          f"Could not audit complete version history for {package}")
    result = sorted(parse_version(row) for page in pages for row in page)
    check(len({row[0] for row in result}) == len(result) and len({row[1] for row in result}) == len(result),
          f"Duplicate package version in registry inventory for {package}")
    return result


def only_managed(tags, package):
    patterns = {
        RELEASE: r"(?:sha-|promoted-)[0-9a-f]{40}|stable",
        WEB: r"sha-[0-9a-f]{40}|ci-[0-9a-f]{40}-[1-9][0-9]*-[1-9][0-9]*",
        OPENCODE: r"sha-[0-9a-f]{40}|input-[0-9a-f]{64}",
    }
    return bool(tags) and all(re.fullmatch(patterns[package], tag) for tag in tags)


class NoRetentionRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def retention_fingerprint(digest):
    return hashlib.sha256(RETENTION_FINGERPRINT_DOMAIN + digest.encode("ascii")).hexdigest()


def production_fingerprints(now):
    """Read one fresh unauthenticated window from the fixed production origin."""
    def unique_fields(pairs):
        value = dict(pairs)
        check(len(value) == len(pairs), "Duplicate production retention fields")
        return value

    opener = build_opener(ProxyHandler({}), NoRetentionRedirect())
    request = Request(PRODUCTION_RETENTION_URL, headers={"Accept": "application/json", "Cache-Control": "no-cache"})
    try:
        with opener.open(request, timeout=5) as response:
            check(response.status == 200 and response.headers.get_content_type() == "application/json" and
                  any(value.strip() == "no-store" for value in response.headers.get("Cache-Control", "").lower().split(",")),
                  "Unexpected production retention response")
            modified = parsedate_to_datetime(response.headers["Last-Modified"])
            check(modified is not None and modified.tzinfo is not None and
                  -timedelta(seconds=60) <= now - modified <= PRODUCTION_RETENTION_MAX_AGE, "Stale production retention snapshot")
            data = response.read(385)
            check(len(data) <= 384, "Oversized production retention snapshot")
        value = json.loads(data, object_pairs_hook=unique_fields)
        check(isinstance(value, dict) and set(value) == {"version", "fingerprints"} and
              type(value["version"]) is int and value["version"] == 1, "Unknown production retention format")
        pins = value["fingerprints"]
        check(isinstance(pins, list) and 1 <= len(pins) <= 3 and
              all(isinstance(pin, str) and RETENTION_FINGERPRINT.fullmatch(pin) for pin in pins) and
              len(set(pins)) == len(pins), "Invalid production retention fingerprints")
        return tuple(pins), modified + PRODUCTION_RETENTION_MAX_AGE
    except (OSError, HTTPException, TypeError, ValueError):
        return None


def plan_retention(snapshot, stable_digest, now, release_reader, accepted):
    """Keep the in-flight stable pointer, accepted CT releases and recent staged candidates."""
    cutoff = now - timedelta(days=7)
    release_versions = snapshot[RELEASE]
    stable_rows = [row for row in release_versions if "stable" in row[2]]
    check(len(stable_rows) == 1 and stable_rows[0][1] == stable_digest,
          "GHCR inventory does not agree with the stable release pointer")

    def known_release(row):
        _, digest, tags, _ = row
        payload = release_reader(digest)
        revision = payload["revision"]
        check(f"sha-{revision}" in tags, f"Missing immutable revision tag for release {digest}")
        archive_markers = [tag for tag in tags if re.fullmatch(r"promoted-[0-9a-f]{40}", tag)]
        check(not archive_markers or archive_markers == [f"promoted-{revision}"],
              f"Archive marker does not match release {digest}")
        return payload

    audit = {row[1]: known_release(row) for row in release_versions if row[2]}
    check(1 <= len(accepted) <= 3 and set(accepted) <= {row[1] for row in release_versions},
          "Production acceptance window does not match the release inventory")
    protected = {stable_digest, *accepted}
    superseded = {row[1] for row in release_versions if row[1] not in protected and
                  any(re.fullmatch(r"promoted-[0-9a-f]{40}", tag) for tag in row[2])}
    expired = {RELEASE: [], WEB: [], OPENCODE: []}
    referenced = {WEB: set(), OPENCODE: set()}
    superseded_images = {WEB: set(), OPENCODE: set()}
    for row in release_versions:
        _, digest, tags, created = row
        if (digest not in protected and only_managed(tags, RELEASE) and
                (digest in superseded or created <= cutoff)):
            expired[RELEASE].append(row)
            if digest in superseded:
                payload = audit[digest]
                superseded_images[WEB].add(payload["web"].split("@", 1)[1])
                superseded_images[OPENCODE].add(payload["opencode"].split("@", 1)[1])
        else:
            # A previously tagged OCI manifest with no tags may be pinned outside this
            # workflow. Preserve it and its references if it is a valid release.
            payload = audit.get(digest) or release_reader(digest)
            referenced[WEB].add(payload["web"].split("@", 1)[1])
            referenced[OPENCODE].add(payload["opencode"].split("@", 1)[1])
    for package in (WEB, OPENCODE):
        check(referenced[package] <= {row[1] for row in snapshot[package]},
              f"Registry inventory is missing images referenced by retained releases: {package}")
        for row in snapshot[package]:
            _, digest, tags, created = row
            if (digest not in referenced[package] and only_managed(tags, package) and
                    (digest in superseded_images[package] or created <= cutoff)):
                expired[package].append(row)
    return expired, referenced


def cleanup(apply, expected_revision=None, *, accepted_revision=None):
    require_trusted_ref()
    if accepted_revision is not None:
        if not REVISION.fullmatch(accepted_revision):
            print("Production acceptance notification has no valid full revision. Retention skipped all deletions.")
            return None
        check(expected_revision is None, "Expected revision and production acceptance revision cannot both be supplied")
        expected_revision = accepted_revision
    if expected_revision is not None:
        check(REVISION.fullmatch(expected_revision), "Invalid release revision for retention")
    stable = resolve(RELEASE, "stable", optional=True)
    if stable is None:
        print("No stable OCI release exists yet. Retention did not remove any versions.")
        return None
    if expected_revision is not None:
        revision = read_release(stable)["revision"]
        if revision != expected_revision:
            print(f"Stable points to {revision}. Skipping retention for completed run {expected_revision}.")
            return None
        check(resolve(RELEASE, f"sha-{expected_revision}") == stable,
              "Stable does not match the completed run's immutable release")
    checked_at = datetime.now(timezone.utc)
    window = production_fingerprints(checked_at)
    if window is None:
        print("Production acceptance window is unavailable or stale. Retention skipped all deletions.")
        return None
    fingerprints, valid_until = window
    if accepted_revision is not None and retention_fingerprint(stable) != fingerprints[0]:
        print("The stable release is not the current CT acceptance. Retention skipped all deletions.")
        return None
    snapshot = {package: versions(package) for package in (RELEASE, WEB, OPENCODE)}
    accepted = {row[1] for row in snapshot[RELEASE] if retention_fingerprint(row[1]) in fingerprints}
    if len(accepted) != len(fingerprints):
        print("A production acceptance pin is missing from the active registry. Retention skipped all deletions.")
        return None
    plan, referenced = plan_retention(snapshot, stable, checked_at, read_release, accepted)
    for package, digests in referenced.items():
        for digest in sorted(digests):
            check(resolve(package, digest) == digest, f"Unreadable image referenced by a retained release: {package}")
    check(resolve(RELEASE, "stable") == stable, "Stable changed during the retention audit")
    rows = ["## GHCR release retention", "", f"Stable digest {stable}",
            f"Production releases pinned: {len(accepted)}", "",
            "| Package | Version | Manifest | Layer bytes |", "| --- | ---: | --- | ---: |"]
    for package, candidates in plan.items():
        for version_id, digest, _, _ in candidates:
            manifest = manifest_bytes(package, digest)
            expected_types = {IMAGE_TYPE} if package == RELEASE else {IMAGE_TYPE, DOCKER_IMAGE_TYPE}
            check(manifest.get("mediaType") in expected_types, f"Unknown media type for {package} {digest}")
            size = sum(layer["size"] for layer in manifest["layers"])
            rows.append(f"| {package} | {version_id} | {digest} | {size} |")
    rows.extend(["", f"{'Apply' if apply else 'Dry run'}: {sum(map(len, plan.values()))} eligible versions.",
                 "Layer sizes are manifest sizes. GHCR may share layers across retained images."])
    annotate_summary(rows)

    if not apply or not any(plan.values()):
        return stable
    check(all(versions(package) == inventory for package, inventory in snapshot.items()),
          "Registry inventory changed during the retention audit")
    for package, candidates in plan.items():
        if package != RELEASE and candidates:
            expected = [row for row in snapshot[RELEASE] if row not in plan[RELEASE]]
            check(versions(RELEASE) == expected, "Release inventory changed before dependent image cleanup")
        for candidate in candidates:
            version_id, digest, _, _ = candidate
            path = f"{version_path(package)}/{version_id}"
            current = parse_version(json.loads(github(path)))
            check(current == candidate, f"Package version {version_id} changed after the audit")
            check(resolve(RELEASE, "stable") == stable, "Stable changed before a version deletion")
            if datetime.now(timezone.utc) > valid_until:
                print("Production acceptance window expired during the audit. Retention skipped the remaining deletions.")
                return None
            github("--method", "DELETE", path)
            print(f"Deleted {package} {version_id} {digest}", flush=True)
    return stable


def cleanup_build_cache(apply, stable=None):
    require_trusted_ref()
    active = resolve(CACHE, "web", optional=True)
    if active is None:
        print("No private BuildKit cache is available.")
        return
    inventory = versions(CACHE)
    check([row[1] for row in inventory if "web" in row[2]] == [active],
          "BuildKit cache inventory does not match its active tag")
    cutoff = datetime.now(timezone.utc) - timedelta(days=7)
    candidates = []
    for row in inventory:
        _, digest, tags, created = row
        if tags or digest == active or created > cutoff:
            continue
        manifest = manifest_bytes(CACHE, digest)
        if (manifest.get("mediaType") == IMAGE_TYPE and
                manifest.get("config", {}).get("mediaType") == BUILDKIT_CACHE_TYPE):
            candidates.append((row, sum(layer["size"] for layer in manifest["layers"])))
    annotate_summary([
        "## Private BuildKit cache",
        f"Active web cache {active}",
        f"{'Apply' if apply else 'Dry run'}: {len(candidates)} expired untagged cache manifests.",
        *[f"- Version {row[0]} {row[1]}, {size} layer bytes" for row, size in candidates],
    ])
    if not apply:
        return
    for candidate, _ in candidates:
        version_id, digest, _, _ = candidate
        check(resolve(CACHE, "web") == active, "Active BuildKit cache changed during cleanup")
        path = f"{version_path(CACHE)}/{version_id}"
        check(parse_version(json.loads(github(path))) == candidate, "BuildKit cache version changed after the audit")
        if stable is not None:
            check(resolve(RELEASE, "stable") == stable, "Stable changed before a cache version deletion")
        github("--method", "DELETE", path)
        print(f"Deleted {CACHE} {version_id} {digest}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    load = sub.add_parser("load")
    load.add_argument("archive")
    load.add_argument("docker_tag")
    load.add_argument("revision")
    load.add_argument("--opencode-inputs")
    probe = sub.add_parser("probe-sidecar")
    probe.add_argument("revision")
    stage = sub.add_parser("stage-web")
    stage.add_argument("revision")
    stage.add_argument("--archive", required=True)
    stage.add_argument("--digest", required=True)
    push = sub.add_parser("publish")
    push.add_argument("revision")
    push.add_argument("--web-stage", required=True)
    push.add_argument("--web-digest", required=True)
    push.add_argument("--opencode-archive")
    push.add_argument("--opencode-digest", required=True)
    push.add_argument("--opencode-inputs", required=True)
    for command_parser in (probe, stage, push):
        command_parser.add_argument("--channel", choices=CHANNELS, default="production")
    prune = sub.add_parser("cleanup")
    prune.add_argument("--apply", action="store_true")
    revisions = prune.add_mutually_exclusive_group()
    revisions.add_argument("--expected-revision")
    revisions.add_argument("--accepted-revision")
    args = parser.parse_args()
    if args.action == "load":
        load_image(args.archive, args.docker_tag, args.revision, args.opencode_inputs)
    elif args.action == "probe-sidecar":
        probe_sidecar(args.revision, args.channel)
    elif args.action == "stage-web":
        stage_web(args.revision, args.archive, args.digest, args.channel)
    elif args.action == "publish":
        publish(args)
    else:
        stable = cleanup(args.apply, args.expected_revision, accepted_revision=args.accepted_revision)
        if stable is not None or not args.apply and args.expected_revision is None and args.accepted_revision is None:
            cleanup_build_cache(args.apply, stable)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
        raise SystemExit(f"CAD registry: {error}") from error
