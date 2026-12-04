# best-agent distributions

Standalone CLI/TUI binaries for macOS, Linux (glibc), and Windows, on ARM64 and x64.
Download an archive from [Releases](https://github.com/Simon-He95/best-agent-releases/releases), verify it against `SHA256SUMS`, extract it, then run `install.sh` (macOS/Linux) or `install.ps1` (Windows). Node.js and npm are not needed to install or run these archives. Each archive includes installation instructions.

Releases are published only after all six native runners pass installation with Node absent and unusable, real PTY/ConPTY TUI interaction, native dependency checks, and CPU supervisor checks. `acceptance.json` identifies the source commit and checked targets. Seven npm tarballs are attached for later registry publication; this workflow never publishes to npm.

This repository contains distribution tooling and final artifacts. Application source remains private. A binary distribution is not a guarantee against reverse engineering.

## Maintainers

`native-read-helper.yml` is a manual, verification-only six-platform build. Supply an exact private `source_sha` and matching CLI `version`. It writes requests only inside each runner checkout, leaves the tracked public build request unchanged, uses the exact private candidate's build driver with encrypted diagnostics, and keeps the resulting Release draft. It never invokes npm publication or the normal distribution publication step. POSIX runners additionally assert native helper execution, source errors and permission denial in the installed standalone CLI; Windows retains its unsupported sandbox filesystem behavior. A successful verification is evidence for the private integration, not a product default switch.

Select `artifact=rust` to verify the OpenTUI archive on the same six matching hosts. This job
checks the exact private source commit and CLI version, builds the locked OpenTUI source, runs
the bundled installer with Node absent from its PATH, checks the executable and alias, and replays
workspace reads, directory listing, literal search, file metadata,
missing paths and history restart. On Windows the fixture also checks directory creation, file and empty directory
removal, receipt-checked file writes, exact text edits, committed workspace manifests and foreground `exec`.
Linux and macOS
use a PTY to check late Markdown references, Shell before provider setup, and delivery of a
conversation Shell report with the next human message. Windows checks these interactions in
ConPTY and observes native exit before closing the terminal. Both Windows runners exercise the
shared workspace text contracts. The workflow stores each archive and its verification record
as encrypted Actions artifacts after the runner passes those checks.

Each matching host also builds an optional CPU Light OCR archive. The builder fetches the
pinned model and platform PDFium packages, builds the pinned native bridge, and embeds the
optional archive and manifest digests in the Rust executable. The CLI installer archive and
the OCR archive stay separate. A runtime check recognizes a real PNG and a scanned PDF. A
terminal replay verifies install, enable, extract, uninstall, and resume on the packaged
binary using PTY on POSIX and ConPTY on Windows.
Cargo builds the Rust OpenTUI binding from the source checkout and fetches the pinned native ABI
and `stream-markdown-rs` from their public repositories.
For Rust logs, use `native-diagnostics.yml` with the verification `run_id`, the selected filenames
such as `rust-win32-arm64.log.enc`, and a recipient RSA public key.

Once the six-platform Rust verification succeeds, use the authenticated GitHub CLI from the
private source checkout to retrieve the exact candidate archives. Set `run_id` to the
verification run ID and `source_sha` to the full verified source commit.

```sh
node scripts/public-distribution/fetch-rust-archives.mjs \
  --run "$run_id" --source "$source_sha" --output ./rust-candidate --require-ocr
```

The command holds a temporary recipient key in memory and verifies all six source, target and
archive hashes before writing the output directory. It writes the archives, their SHA-256 files
and one acceptance record with the installed payload sizes and Node-free installer checks.
The `SHA256SUMS` file covers the six CLI archives, the acceptance record, and any optional
archives at their paths under `optional/`. Run `shasum -a 256 -c SHA256SUMS` from the output
directory to verify the staged tree.
Optional archives are written under `optional/<target>/` with separate checksums. To install
Light OCR, place the matching optional archive next to the installed Rust executable and use
`/plugins`. Omit `--require-ocr` when retrieving older standalone CLI-only verification runs.
The verification workflow uses one-day artifact retention.

The verified Rust archives can also form a local npm candidate.

```sh
python3 scripts/public-distribution/stage-rust-npm.py \
  --archives ./rust-candidate --source "$source_sha" --output ./rust-npm-candidate
```

This writes seven npm tarballs, `native-npm-acceptance.json`, and `SHA256SUMS`. Each
platform tarball carries its verified native executable and notices. Installing
the root package with npm runs a postinstall script that checks the selected
executable and links it into the launch path. Filesystems without hard links use
a copy. Both `best-agent` and `b8` launch the linked executable directly after
installation. On npm versions that restrict lifecycle scripts, permit the
root package's postinstall using npm's `--allow-scripts=@best-agent/cli` option
for a registry install. For a local tarball, npm matches the resolved `file:`
source. The replay command below authorizes only that verified file.
The local candidate does not change the active release workflow.

Before promoting existing npm tarballs, the same tool preflights them against
the original verified archives and the reviewed launcher.

```sh
python3 scripts/public-distribution/stage-rust-npm.py \
  --archives ./rust-candidate --source "$source_sha" --verify ./rust-npm-candidate
```

This checks the source receipt, the exact seven npm manifests, the archive
payloads and notices, the launcher files, and the executable modes. The verifier
reads the candidate in place and does not run package scripts.

The release command can preflight the same local candidate from any checkout.

```sh
pnpm release:tui 0.0.30 --dry-run \
  --rust-archives ./rust-candidate --rust-npm ./rust-npm-candidate --source "$source_sha"
```

Pass the exact version and 40-character source SHA from the producer receipt.
This mode verifies the local files without contacting GitHub or npm.

To replay a preflighted npm candidate on macOS or Windows, pass the absolute path to the
`npm-cli.js` for the Node installation and an unused output directory. The
terminal fixture requires the pinned dependencies from
`scripts/tests/install-standalone-pty-driver.mjs`.

```sh
node scripts/public-distribution/replay-rust-npm.mjs \
  --candidate ./rust-npm-candidate --npm-cli "$npm_cli" --output ./rust-npm-replay
```

Use npm 12.1 or newer for the Windows replay. Earlier versions cannot match
Windows tarball paths in the strict script allowlist.
[npm CLI fix](https://github.com/npm/cli/pull/9914)

The replay installs the matching local tarballs with npm offline in a fresh
prefix, verifies the installed executable digest, and exercises both aliases
with Node absent from PATH. Windows checks cmd.exe and PowerShell before
running the digest-matched executable in ConPTY. The terminal fixture covers
late references, Shell, and paste preview.

A retained Rust build can be replayed on Windows ARM64 and x64 through
`native-read-helper.yml`. Use the exact verifier commit, original successful
run ID and producer commit, and the producer's version.

```sh
gh workflow run native-read-helper.yml --repo Simon-He95/best-agent-releases --ref main \
  -f artifact=rust -f source_sha="$verifier_sha" -f version="$version" \
  -f producer_run_id="$run_id" -f producer_source_sha="$source_sha"
```

This route stages the packages on Linux, transfers the Windows candidate
as encrypted artifacts and runs only the two Windows jobs. The jobs use
pinned npm 12.2.3 for installation and reuse the producer binaries. Use `native-diagnostics.yml` with the
replay run ID and the matching `rust-npm-win32-*.log.enc` or
`rust-npm-win32-*.receipt.enc` filenames for private evidence.

The Linux GNU 0.0.30 candidate binaries both require glibc 2.39. The six-platform
verification uses Ubuntu 24.04 for Linux.

### Rust release bundle

Prepare the local GitHub Release asset set from the verified archives, npm
candidate, and Windows receipts from the same npm replay run. Use the decrypted
`rust-npm-win32-arm64.receipt` and `rust-npm-win32-x64.receipt` from the
encrypted diagnostic export. Use the receipt format that includes the replay
run ID and npm package digests.

```sh
node scripts/public-distribution/prepare-rust-release.mjs \
  --archives ./rust-candidate --npm ./rust-npm-candidate --replays ./windows-receipts \
  --replay-run "$npm_replay_run" --source "$source_sha" --output ./rust-release
```

The command validates copies of the inputs, then writes `assets/` and
`rust-release-request.json` in one operation. The asset set contains six CLI
archives, their checksum sidecars, seven npm packages, three acceptance files,
and `SHA256SUMS`. The public replay receipt contains terminal outcomes and
hashes. The encrypted diagnostic export retains the raw logs.

The publisher defaults to `runtime=rust` and selects the Rust request from the
tagged distribution commit. It checks the six-platform producer run, both Windows npm
jobs, and the staged package digests before registry access. The workflow
defaults to dry-run. The existing SEA release path uses the same package order
and registry integrity checks.

Public CLI release defaults to the Rust bundle. Preview promotion with the exact producer version.

```sh
pnpm release:tui "$version" --rust-bundle ./rust-release --dry-run
```

The preview checks the local assets, the producer and replay runs, any
existing GitHub Release, and the npm version and integrity. Live promotion
requires a clean private `main` checkout at the bundle's exact source and
version. Run the same command without `--dry-run` to stage the distribution
request and verified assets in a GitHub Release draft. The command checks
the complete draft against the local hashes before publishing it and
dispatching `publish.yml` with `runtime=rust`. Rerunning with the same bundle
fills missing draft assets or resumes from the byte-identical published
Release. npm resumes only when existing versions have matching package
integrity and distribution tags.

For a legacy SEA release, run `pnpm release:tui --legacy-sea [version]` from the private source repository's clean `main` checkout. Omitting the version opens the bumpp version selector using the current remote-synchronized CLI version; choosing a version continues the release and cancelling stops it. The selector does not modify files. It fast-forwards main, commits the CLI version, calls `distribute:cli`, waits for the exact six-platform build, then dispatches this repository's existing `publish.yml` and waits until npm versions pass visibility, integrity and channel checks. Prerelease versions use `beta`; stable versions use `latest`. Use `pnpm release:tui --legacy-sea [version] --dry-run` to print the plan without changing the version, committing, pushing or dispatching any workflow. Keep the command running between phases. It requires authenticated GitHub CLI 2.92+ and the existing seven trusted publisher connections, with no local npm login or token. A failed step stops the chain. After interruption, let an already-running CI finish before retrying. When main still points at the same release commit, rerunning with the same explicit version reuses an accepted Release without another version bump or native rebuild; if main has advanced, recover the original Release through `publish.yml` rather than reusing its npm version for different source.

Run `pnpm distribute:cli` from a clean source checkout. It pushes the source commit, synchronizes only the public tooling and `build-request.json`, and pushes this repository to trigger CI. Watch the Actions run for completion. A failed target leaves an unpublished draft.

Only trusted pushes to `main` and manual runs on `main` can build. CI uses a read-only source deploy key. Raw build output and validation metadata are encrypted with AES-256-GCM; encrypted staging assets are removed before a successful Release is published. No source checkout, source maps, raw logs or internal build reports are uploaded as public release assets. The embedded JavaScript inside a SEA is still part of the distributed program.

A failed target uploads its encrypted log as `<target>.log.enc` on the draft Release before the job exits, and the job log prints that asset name. Decrypt it with the same `BUILD_ENCRYPTION_KEY` the workflow holds:

```sh
gh release download <tag> --repo Simon-He95/best-agent-releases -p <target>.log.enc -D /tmp/diagnostics
BUILD_ENCRYPTION_KEY=<key> node build.mjs decrypt /tmp/diagnostics/<target>.log.enc /tmp/diagnostics/<target>.log
```

## Manual npm publication

`publish.yml` has only a manual trigger and defaults to `dry_run=true`. It accepts an existing Release tag, never builds application source, and needs no source deploy key or build encryption key. Before any npm write it verifies the Release's assets and digests, the historical source request, and the required build and acceptance receipts for the selected runtime. It also checks package identities and the launcher's exact six platform dependencies. A draft, failed build, missing target, altered bytes, or conflicting registry version blocks publication.

For a legacy Release accepted by `pnpm distribute:cli`, pass `runtime=sea` explicitly. Replace the example tag with the accepted tag.

```sh
gh workflow run publish.yml --repo Simon-He95/best-agent-releases --ref main \
  -f release_tag=cli-v0.0.17-beta.1-0123456789ab -f runtime=sea -f npm_tag=beta -f dry_run=true
gh run watch --repo Simon-He95/best-agent-releases --exit-status
```

Only when ready to publish, run the same command with `-f dry_run=false`. Six platform packages publish first; the launcher publishes last. All seven package versions are preflighted before the first write. After an interrupted publish, rerun with the same Release and channel: only byte-identical existing versions already on that channel are skipped. Conflicting bytes or a different existing dist-tag fail before publication; dist-tag promotion is a separate explicit npm operation. Use `npm_tag=latest` only for a stable version without a prerelease suffix.

npm [scans new uploads before making them installable](https://github.blog/changelog/2026-07-28-npm-publish-time-malware-scanning-and-dual-use-metadata/). A successful `npm publish` response can precede registry visibility by several minutes. The workflow waits for all six platform versions, matching tarball integrity and channel, before publishing the launcher, then waits for the launcher too. These waits share a 45-minute deadline; the job has a 60-minute timeout. A retry returning `E409` for the same previously staged version enters the same visibility and integrity checks; it never counts as proof of successful publication on its own. Dry runs perform no availability wait. A timeout leaves the accepted uploads intact and reports the pending packages; it does not approve/reject staged packages or bypass npm scanning.

### npm permissions

Use [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) rather than adding an npm token to this repository. On npmjs.com, open each package's **Settings → Trusted publishing → GitHub Actions** and configure:

| Field                | Value                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------- |
| Organization or user | `Simon-He95`                                                                                  |
| Repository           | `best-agent-releases`                                                                         |
| Workflow filename    | `publish.yml` (without `.github/workflows/`)                                                  |
| Environment name     | Leave empty; the workflow does not declare an environment                                     |
| Allowed actions      | Enable direct `npm publish`; this workflow does not use `npm stage publish` or `npm dist-tag` |

Apply this to all seven packages:

- `@best-agent/cli`
- `@best-agent/cli-darwin-arm64`
- `@best-agent/cli-darwin-x64`
- `@best-agent/cli-linux-arm64-gnu`
- `@best-agent/cli-linux-x64-gnu`
- `@best-agent/cli-win32-arm64`
- `@best-agent/cli-win32-x64`

The workflow uses GitHub-hosted runners, Node 24.15.0, npm 11.21.1, and `id-token: write`. Generated packages identify this public distribution repository for OIDC/provenance; older Release tarballs without that metadata are rejected and must not be silently repacked. Build a new source commit to obtain compatible tarballs.

An npm account with package administration rights must configure each trusted publisher. Newly configured trusted publishers must complete a successful publication within two days or be recreated; a dry run does not validate the connection. Configure authorization close to the intended real publication date.

Alternatively, with npm 11.21.1 and a logged-in maintainer account, configure all seven existing packages from the terminal (this changes permissions, not package versions):

```sh
npm login --registry=https://registry.npmjs.org
for package in \
  @best-agent/cli \
  @best-agent/cli-darwin-arm64 \
  @best-agent/cli-darwin-x64 \
  @best-agent/cli-linux-arm64-gnu \
  @best-agent/cli-linux-x64-gnu \
  @best-agent/cli-win32-arm64 \
  @best-agent/cli-win32-x64
do
  npm trust github "$package" --repo Simon-He95/best-agent-releases \
    --file publish.yml --allow-publish --yes --registry=https://registry.npmjs.org || break
  sleep 2
done
```

Complete npm's 2FA prompts. Existing trusted publisher settings should be inspected before adding this connection; do not revoke other publishers as part of this setup.
