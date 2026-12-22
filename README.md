# best-agent distributions

Standalone CLI/TUI binaries for macOS, Linux (glibc), and Windows, on ARM64 and x64.
Download an archive from [Releases](https://github.com/Simon-He95/best-agent-releases/releases), verify it against `SHA256SUMS`, extract it, then run `install.sh` (macOS/Linux) or `install.ps1` (Windows). Node.js and npm are not needed to install or run these archives. Each archive includes installation instructions.

Every release binds its assets to one exact private source commit. `acceptance.json` records that commit, the version and each target's archive and executable digest. The source repository builds the same archive locally with `scripts/pack-cli-native.py`.

This repository contains distribution tooling and final artifacts. Application source remains private. A binary distribution is not a guarantee against reverse engineering.

## Cutting a release

1. In the private repository, set the version in `apps/native-tui/VERSION`, commit it on `main`, and run `pnpm test:full` there. The source gate below repeats the merge gate on the exact commit.
2. Replace `build-request.json` here with that commit and version, then push to `main`. The push is the only thing that starts a release.

```json
{
  "sourceRepository": "Simon-He95/best-agent",
  "sourceSha": "<40-character commit>",
  "version": "<apps/native-tui/VERSION>"
}
```

`build.yml` then runs three jobs:

| Job | What it does |
| --- | --- |
| `build` | On each of the six matching hosts, checks out the private source with a read-only deploy key, builds the archive with `scripts/pack-cli-native.py` (pinned Rust 1.98.1, pinned OpenTUI revision, `zig` for the native library), writes the archive and its receipt, and uploads both to a draft Release. |
| `source-gate` | Runs `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm test` on the same commit on a macOS runner. |
| `distribute` | Downloads the six archives, checks each archive against its receipt and the request, writes `acceptance.json` and `SHA256SUMS`, and publishes the prerelease. |

The tag is `cli-v<version>-<first 12 characters of the commit>`. A tag that is already published is never replaced: `prepare` refuses and the run stops. A failed host leaves the draft unpublished.

Within each host, `scripts/pack-cli-native.py` fetches the OpenTUI source at the revision pinned in `Cargo.lock`, builds the native library with `zig`, builds `best-agent-rust` in release mode with `opentui/static`, and writes `best-agent-native-<version>-<target>.tar.gz` (or `.zip`) with a `.sha256` sidecar and a JSON receipt. The receipt names the archive, executable and notice digests, the OpenTUI revision and the Rust compiler. `apps/native-tui/tests/distribution.py` then installs the archive into an isolated prefix whose installer environment has no Node, verifies the exact archive members, checks the installed binary and license digests, and runs the installed commands with `--version` and `--help`.


## Verification workflows

`native-read-helper.yml` builds and replays the same archive on all six hosts without publishing anything. Supply the exact `source_sha` and `version`. The producer checks the OpenCV source archive once before fan-out, retries HTTP 429 with backoff, and shares the pinned archive by artifact ID. CMake independently checks its SHA-256 on each platform. Each host uploads `rust-<target>.archive.enc`, `rust-<target>.metadata.enc`, `rust-<target>.log.enc` and `<target>.log.enc`, encrypted with `BUILD_ENCRYPTION_KEY` and retained for one day.

`native-verify-artifacts.yml` re-checks an already published release. Supply the release `tag`, its `version` and the `source_sha` it was built from; each matching host downloads the archive and its receipt from that release and runs the installed-archive replay again. This needs a release produced by `build.yml`, because the receipt is part of the published assets.


## Benchmarks

`frontierharness-native.yml` builds the native Linux candidate from an exact `source_sha` on Ubuntu 22.04 and runs the FrontierHarness task board inside the task containers. It pins Rust 1.98.1 and zig 0.17.1, mints one Dim OAuth relay session from `FH_DIM_OAUTH_REFRESH` and `FH_DIM_OAUTH_SESSION`, seals it with `FH_RELAY_SESSION_KEY`, and reopens it in each task job. `FH_SECRET_WRITER` writes the refreshed session. The relay forwards only `User-Agent: DimAgent/<version>` and `X-Title: DimCode`; it needs no JavaScript packages from the source tree.

Task scores are public artifacts. Raw logs are encrypted for the `recipient_key` age public key. Record the model, reasoning effort, attempt budget, arm, context cap and runner platform with every batch.

## Diagnostics

Build and verification logs are encrypted with AES-256-GCM under `BUILD_ENCRYPTION_KEY`. Decrypt a build log with the same key the workflow holds:

```sh
gh release download <tag> --repo Simon-He95/best-agent-releases -p <target>.log.enc -D /tmp/diagnostics
BUILD_ENCRYPTION_KEY=<key> node build.mjs decrypt /tmp/diagnostics/<target>.log.enc /tmp/diagnostics/<target>.log
```

`native-diagnostics.yml` re-seals selected assets from an existing release or Actions run for an RSA recipient, so a failure can be handed to someone who does not hold `BUILD_ENCRYPTION_KEY`.

## Secrets

| Secret | Purpose |
| --- | --- |
| `SOURCE_SSH_KEY` | read-only deploy key for the private source checkout |
| `BUILD_ENCRYPTION_KEY` | 32-byte base64 AES-256-GCM key for build and verification logs |
| `FH_DIM_OAUTH_REFRESH`, `FH_DIM_OAUTH_SESSION` | Dim OAuth relay session for benchmark runs |
| `FH_RELAY_SESSION_KEY` | seals the minted relay session between jobs |
| `FH_SECRET_WRITER` | writes the refreshed relay session |

No source checkout, source map, raw log or internal report is uploaded as a public release asset.

## npm

Dispatch `native-read-helper.yml` a second time with the six-platform producer run ID and source SHA to stage the seven npm packages. The Windows jobs install the packages offline and verify both aliases in cmd.exe and PowerShell.

`publish.yml` remains for tags that already carry the seven npm tarballs produced by the earlier Rust npm pipeline. `build.yml` does not produce or publish npm packages, and no workflow publishes to npm unless a maintainer runs `publish.yml` with `dry_run=false` on such a tag.

## Maintenance

`build.mjs` is the only driver. `node build.mjs request|prepare|checkout|gate|build|verify|assemble` maps to the steps above; `decrypt` opens one sealed log. `scripts/frontierharness/` holds the benchmark workflows' plan, relay, task preparation and reporting helpers.

After a failed-only rerun, each platform may have succeeded in a different attempt. The stage and diagnostic jobs select the unique unexpired artifact from each current job’s time window, download by ID, and verify the ZIP digest before extracting encrypted members. Logs remain available for unsuccessful builds.

The public repository runs hosted runners. A release needs successful jobs on all six targets; a failing target keeps the Release in draft.
