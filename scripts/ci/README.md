# CI and CAD release

The GitHub workflow checks the API, worker, TypeScript packages and scripts with the CI typecheck project. It checks the web frontend separately. The unit tests use the real Rust exporter built with `Cargo.lock`. The PostgreSQL 16 job runs the website integration suite and the standalone v6 agent suite. The v5, source and fault suites that depend on the local `reference/teril-agent.js` stay outside CI until that file can be audited.

The native job builds and tests both converters once. Unit and integration jobs use three Vitest shards each and verify the same converter bundle from the current workflow run. Preparation gets one minute per attempt. A failed attempt can retry in a fresh directory, with SHA-256 verification for both converter binaries and the SKP fixture before tests start. Each integration shard has an independent PostgreSQL 16 service and runs its files sequentially. Unit jobs can run two isolated workers without PostgreSQL.

Required source fixtures include `agent/bazis-ai-agent.js`, `packages/catalogs/data/fasteners-boyard.config`, `packages/storage/migrations/`, `packages/web-model/assets/`, `crates/b3d-export/src/preview.png`, `crates/b3d-export/fixtures/*.json` and `scripts/acceptance/`. Production secrets, the evidence tree and generated native models stay outside the tests and image build context.

Each run builds one Linux amd64 OCI image. On a trusted push, Buildx writes the manifest to its private GHCR channel by digest. The image job verifies the manifest and configuration, then sets the immutable `ci-<revision>-<run>-<attempt>` tag. Browser runners have read access and pull by digest. Each verifies the repository, revision and architecture before running against its own web, PostgreSQL and fake OpenCode stack on an internal network with a loopback listener. The acceptance job forwards the digest only after every browser suite and the runtime checks pass. The publisher then verifies the candidate again and advances the release pointer when all required jobs succeed. Actions artifacts contain bounded failure diagnostics with a one-day retention.

Trusted pushes run 14 browser jobs. The reference-images job checks the shipped runtime before running its browser scenario. Saved SketchUp scenes are grouped by format version, while the projective preview and Quick Look share their pinned fixtures in one job. The mobile-planner job checks module drawings and guest permissions with the reference cabinet. The assembly-and-documents job runs assembler session, push, and multi-volume PDF ZIP checks on one isolated stack. Use assembly or assembly-documents to run either suite separately.

Pull requests build one OCI archive and pass it to the same 14 browser groups as a one-day Actions artifact. Each group checks the archive SHA-256 from the build job before loading it. The loader verifies the manifest, amd64 platform, and revision before Docker imports it into its containerd store or pulls it through a temporary loopback registry with a legacy store. The build job supplies the artifact name to support partial reruns with the original archive.

Browser jobs prepare PostgreSQL 16 alongside Chromium and the exact web image. The hosted scenario step uses `--postgres-preloaded` and starts PostgreSQL with `--pull never`. Local scenarios use Docker's `missing` pull policy.

Production uses the private `pero-cad-buildcache:web` cache. The weekly audit keeps the active cache and prunes old untagged BuildKit manifests. Trusted staging pushes use their own GitHub Actions BuildKit cache. Export is best effort. The first upload can add to elapsed time because the cache timeout applies to requests during export. The web image has separate dependency and source layers. A fixed epoch lets BuildKit reproduce the compressed bytes of unchanged layers across releases.

The OpenCode image is keyed by a hash of its Dockerfile, pinned base image, ignore rules, config, npm manifest and lock. The publisher installs Skopeo when the key requires a new OpenCode archive. It verifies the new runtime offline before publishing. Both images carry their source repository and build revision labels.

Staging publishes its browser-tested web digest and OpenCode image after
both required jobs succeed on a trusted push to `staging`. The manifest uses
the same schema in `pero-cad-staging-release:staging`, pointing to digests in
`pero-cad-staging-web` and `pero-cad-staging-opencode`. CT116 reads this
pointer every two minutes. Production retention continues to audit the three
production packages. [Staging operations](../../infra/deploy/README.md#стенд-staging).

## Registry contract

- Pointer `ghcr.io/belarusnoob/pero-cad-release:stable`.
- Immutable release tag `sha-<revision>`, where revision is the full Git SHA.
- Artifact type `application/vnd.pero.cad.release.v1+json`. Its single `application/json` layer has the title `release.json`.
- The payload includes `schemaVersion: 1`, `revision`, `platform: "linux/amd64"`, `web`, `opencode` and `opencodeInputs`. The two image references include their package names and full `@sha256:…` digests. `opencodeInputs` is a SHA-256 hash.
- The publisher verifies that both digest references are readable before moving the pointer. The previous stable artifact receives a `promoted-<revision>` archive tag so that staging artifacts from interrupted runs do not count toward the retained release history.

Retention runs after a successful main release workflow, after a production acceptance notification, and weekly. Automatic cleanup after a release requires the completed revision's immutable manifest to match the live `stable` digest. The same concurrency group serializes cleanup with publishing, and the audit checks the current pointer and the package version IDs before deletion.

After successful public acceptance on CT, a release operator can notify the private repository from a workstation with `Contents: write`. Use the complete revision from the accepted CT report and the workstation token in `GH_TOKEN`.

```powershell
$revision = '<full revision from the accepted CT report>'
$body = @{ event_type = 'cad-production-accepted'; client_payload = @{ revision = $revision } } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri 'https://api.github.com/repos/BelarusNoob/pero-cad/dispatches' `
  -Headers @{ Authorization = "Bearer $env:GH_TOKEN"; Accept = 'application/vnd.github+json' } `
  -ContentType 'application/json' -Body $body
```

The existing workflow runs on `main` as the default branch. It applies retention only if the revision matches `stable` and the first fingerprint in the fresh CT snapshot. Malformed or stale notifications skip deletion. The request sends the revision alone and the production server keeps read-only registry access. Weekly retention also runs independently.

The audit keeps the in-flight `stable` release and the three most recent distinct releases accepted by the production watcher, plus all images they reference and versions with manual hold tags. Superseded promotions outside that set and their exclusive images are eligible for cleanup. Unpromoted candidates and their dependencies have a seven-day grace period. The audit also keeps the active BuildKit cache and gives untagged cache revisions seven days.

Retention reads `https://cad.peromebel.by/api/web/release-retention.json` once using TLS without registry credentials or redirects. The response body contains only `version: 1` and up to three full SHA-256 fingerprints. Each fingerprint hashes the ASCII prefix `pero-cad/production-retention/v1:` followed by the full OCI manifest digest including `sha256:`. `Last-Modified` identifies a snapshot refreshed within the last 15 minutes. An unavailable, stale, invalid or unmatched snapshot skips deletions. During a watcher or API rollout, package and cache storage can grow until the endpoint and its pins are available. Publication runs separately from this audit.

The watcher can restore its locally cached accepted images by digest. To retain an older release and both images for registry recovery, add a deliberate manual tag such as `hold-rollback` to that release manifest. A production pin already missing from the live registry requires operator recovery of that exact manifest and its missing images. Retention cannot restore a version that has been removed.

Each CAD package must grant the repository package admin access for deletion via `GITHUB_TOKEN`. The workflow summary reports candidate manifest sizes. For a manual audit, dispatch **CAD registry retention** with **apply** unchecked.

OCI layer sizes in the summary are logical sizes. GHCR can share those layers between image versions.

A trusted main push that changes the retention workflow or the legacy archive script checks the two old Actions archives. The migration checks the pinned artifact IDs and successful historical jobs, then compares the immutable GHCR manifests and web configs with the digests recorded from those jobs. Cleanup-only changes skip the web release workflow. The registry audit uses its own package permissions.
