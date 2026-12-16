import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function readRequest(file) {
  const request = JSON.parse(readFileSync(file, "utf8"));
  if (
    Object.keys(request).sort().join(",") !== "sourceRepository,sourceSha,version" ||
    request.sourceRepository !== "Simon-He95/best-agent" ||
    !/^[a-f0-9]{40}$/.test(request.sourceSha) ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(request.version)
  ) {
    throw new Error("Invalid distribution request.");
  }
  return { ...request, tag: `cli-v${request.version}-${request.sourceSha.slice(0, 12)}` };
}

export function seal(bytes, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
}

export function unseal(bytes, key) {
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

/** Every target this repository publishes. Each runner builds exactly the target it runs on. */
const targets = {
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "linux-arm64-gnu": { platform: "linux", arch: "arm64" },
  "linux-x64-gnu": { platform: "linux", arch: "x64" },
  "win32-arm64": { platform: "win32", arch: "arm64" },
  "win32-x64": { platform: "win32", arch: "x64" },
};

const root = process.cwd();
const source = path.join(root, "source");
const output = path.join(root, "output");
const log = path.join(process.env.RUNNER_TEMP || root, "private-build.log");
const python = process.platform === "win32" ? "python" : "python3";

const [mode, target] = process.argv.slice(2);

function key() {
  const value = Buffer.from(process.env.BUILD_ENCRYPTION_KEY || "", "base64");
  if (value.length !== 32) throw new Error("BUILD_ENCRYPTION_KEY must contain a 32-byte base64 key.");
  return value;
}

function childEnvironment(command, extraEnvironment = {}) {
  const env = { ...process.env, ...extraEnvironment };
  if (command !== "gh") delete env.GH_TOKEN;
  delete env.BUILD_ENCRYPTION_KEY;
  delete env.SOURCE_SSH_KEY;
  delete env.RUST_CLASSIC_SSH_KEY;
  return env;
}

/** Runs one command into the encrypted log. Arguments never reach the public job log. */
function run(command, args, cwd = source, privateOutput = true, extraEnvironment = {}) {
  const fd = privateOutput ? openSync(log, "a") : undefined;
  const result = spawnSync(command, args, {
    cwd,
    env: childEnvironment(command, extraEnvironment),
    shell: process.platform === "win32" && command !== "gh" && command !== process.execPath,
    stdio: privateOutput ? ["ignore", fd, fd] : ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (fd !== undefined) closeSync(fd);
  if (result.error) appendFileSync(log, `${result.error.stack}\n`);
  if (!privateOutput) appendFileSync(log, `${result.stdout || ""}${result.stderr || ""}`);
  if (result.error || result.status !== 0) {
    const stage = command === "pnpm" || command === "corepack" ? ` ${args[0] ?? ""}` : "";
    throw new Error(
      `${command}${stage} failed (exit ${result.status ?? "spawn"}); diagnostics are encrypted.`,
    );
  }
  return result.stdout;
}

function gh(args) {
  return run("gh", args, root, false);
}

function digest(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function step(label, action) {
  const started = Date.now();
  console.log(`Native build: ${label}`);
  try {
    return action();
  } catch (error) {
    throw new Error(`${label}: ${error.message}`);
  } finally {
    console.log(`Native build elapsed: ${label} (${Date.now() - started} ms)`);
  }
}

function checkoutPrivate(repository, revision, destination, deployKey, shallow = false) {
  if (!deployKey?.trim())
    throw new Error(`Read-only checkout credential missing for ${repository}.`);
  const identity = path.join(process.env.RUNNER_TEMP, "source-build.key");
  const knownHosts = path.join(process.env.RUNNER_TEMP, "source-build.known_hosts");
  writeFileSync(identity, `${deployKey.trim()}\n`, { mode: 0o600, flag: "wx" });
  try {
    if (process.platform === "win32") {
      run(
        "icacls.exe",
        [
          identity,
          "/inheritance:r",
          "/grant:r",
          `${process.env.USERDOMAIN}\\${process.env.USERNAME}:F`,
          "/remove:g",
          "*S-1-5-11",
          "*S-1-5-32-545",
          "*S-1-1-0",
        ],
        root,
      );
    }
    const { ssh_keys: hosts } = JSON.parse(gh(["api", "meta"]));
    writeFileSync(knownHosts, hosts.map((host) => `github.com ${host}`).join("\n") + "\n");
    const ssh = `ssh -i "${identity.replaceAll("\\", "/")}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${knownHosts.replaceAll("\\", "/")}"`;
    run("git", ["init", destination], root);
    run("git", ["remote", "add", "origin", `git@github.com:${repository}.git`], destination);
    run(
      "git",
      ["fetch", ...(shallow ? ["--depth=1"] : []), "origin", revision],
      destination,
      true,
      { GIT_SSH_COMMAND: ssh },
    );
    run("git", ["checkout", "--detach", "FETCH_HEAD"], destination);
  } finally {
    rmSync(identity, { force: true });
    rmSync(knownHosts, { force: true });
  }
}

function archiveName(version, target) {
  return `best-agent-native-${version}-${target}.${target.startsWith("win32") ? "zip" : "tar.gz"}`;
}

function requireTarget(target) {
  const entry = targets[target];
  if (!entry) throw new Error("Unknown target.");
  if (entry.platform !== process.platform || entry.arch !== process.arch)
    throw new Error("Runner does not match requested target.");
}

function requireVersion(request) {
  const version = readFileSync(path.join(source, "apps/native-tui/VERSION"), "utf8").trim();
  if (version !== request.version) throw new Error("Source version does not match request.");
}

/** Builds the standalone archive on this host and returns its receipt. */
function pack(request, target) {
  const stage = path.join(output, target);
  const opentui = path.join(stage, "opentui");
  rmSync(opentui, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  step("standalone archive", () =>
    run(python, [
      "scripts/pack-cli-native.py",
      stage,
      "--fetch-opentui",
      opentui,
      "--target-dir",
      path.join(stage, "cargo"),
    ]),
  );
  const name = archiveName(request.version, target);
  const archive = path.join(stage, name);
  const receipt = JSON.parse(readFileSync(`${archive}.json`, "utf8"));
  if (receipt.archive !== name || receipt.archiveSha256 !== digest(archive))
    throw new Error("Archive receipt does not match the built archive.");
  return { name, archive, receipt };
}

function evidence(request, target, name, archive, receipt, distribution) {
  return {
    sourceRepository: request.sourceRepository,
    sourceSha: request.sourceSha,
    version: request.version,
    target,
    archive: name,
    archiveBytes: statSync(archive).size,
    archiveSha256: digest(archive),
    receipt,
    ...(distribution === undefined ? {} : { distribution }),
  };
}

async function main() {
  if (mode === "decrypt") {
    const [input, destination] = process.argv.slice(3);
    writeFileSync(destination, unseal(readFileSync(input), key()), { mode: 0o600 });
    return;
  }
  const request = readRequest(path.join(root, "build-request.json"));
  if (mode === "request") {
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${request.sourceSha}\ntag=${request.tag}\n`);
    return;
  }
  mkdirSync(output, { recursive: true });
  if (mode === "prepare") {
    const view = spawnSync(
      "gh",
      ["release", "view", request.tag, "--repo", process.env.GITHUB_REPOSITORY, "--json", "isDraft"],
      { encoding: "utf8" },
    );
    if (view.status === 0) {
      if (!JSON.parse(view.stdout).isDraft)
        throw new Error(
          "This source commit already has a published distribution; refusing to replace it.",
        );
      return;
    }
    gh([
      "release",
      "create",
      request.tag,
      "--repo",
      process.env.GITHUB_REPOSITORY,
      "--draft",
      "--prerelease",
      "--target",
      process.env.GITHUB_SHA,
      "--title",
      `best-agent ${request.version} (${request.sourceSha.slice(0, 12)})`,
      "--notes",
      `Six-platform standalone binaries built from ${request.sourceSha}. Acceptance pending.`,
    ]);
    return;
  }
  if (mode === "checkout") {
    requireTarget(target);
    checkoutPrivate(
      request.sourceRepository,
      request.sourceSha,
      source,
      process.env.SOURCE_SSH_KEY,
      true,
    );
    return;
  }
  if (mode === "gate") {
    step("frozen dependencies", () => {
      run("corepack", ["enable"], source);
      run("corepack", ["install"], source);
      run("pnpm", ["install", "--frozen-lockfile"]);
    });
    step("typecheck", () => run("pnpm", ["typecheck"]));
    step("lint", () => run("pnpm", ["lint"]));
    step("format", () => run("pnpm", ["format:check"]));
    step("tests", () => run("pnpm", ["test"]));
    return;
  }
  if (mode === "rust-verify") {
    const verificationKey = key();
    if (!target || !/^[a-z0-9-]+$/u.test(target))
      throw new Error("Invalid Rust target identifier.");
    const stage = path.join(root, ".rust-verification");
    const archiveName = `best-agent-native-${request.version}-${target}.${process.platform === "win32" ? "zip" : "tar.gz"}`;
    const archive = path.join(stage, "dist", archiveName);
    try {
      const { cliSeaTargets } = await import(
        pathToFileURL(path.join(source, "scripts/cli-sea-targets.mjs"))
      );
      const platform = cliSeaTargets.find((item) => item.id === target);
      if (!platform || platform.platform !== process.platform || platform.arch !== process.arch)
        throw new Error("Runner does not match requested Rust target.");
      const checkedOut = run("git", ["rev-parse", "HEAD"], source, false).trim();
      const modified = run("git", ["status", "--porcelain", "--untracked-files=no"], source, false);
      if (checkedOut !== request.sourceSha || modified)
        throw new Error("Checked-out source does not match the Rust verification request.");
      if (
        readFileSync(path.join(source, "apps/native-tui/VERSION"), "utf8").trim() !==
        request.version
      )
        throw new Error("Source version does not match the Rust verification request.");
      mkdirSync(stage, { recursive: true });
      const cache = path.join(root, "native-deps.enc");
      const cacheKey = process.env.NATIVE_CACHE_KEY &&
        createHmac("sha256", verificationKey).update(process.env.NATIVE_CACHE_KEY).digest();
      const compressed = path.join(stage, "dependencies.tar.gz");
      if (cacheKey && existsSync(cache)) {
        let bytes;
        try {
          bytes = unseal(readFileSync(cache), cacheKey);
        } catch {
          console.log("Ignoring unauthenticated dependency cache.");
        }
        if (bytes) {
          writeFileSync(compressed, bytes);
          run("tar", ["-xzf", "dependencies.tar.gz"], stage);
          rmSync(compressed);
          console.log("Restored authenticated native dependencies.");
        }
      }
      const ocrStage = path.join(stage, "native-ocr");
      step("Pinned native Light OCR package", () =>
        run("python", ["scripts/prepare-native-ocr.py", target, ocrStage]),
      );
      const ocr = JSON.parse(readFileSync(path.join(ocrStage, "pins.json"), "utf8"));
      const ocrArchive = path.join(ocrStage, "best-agent-light-ocr-0.5.7.zip");
      const { ocrTarget, verifyOcrReceipt } = await import(
        pathToFileURL(path.join(source, "scripts/public-distribution/rust-archive-pair.mjs"))
      );
      if (ocr.target !== ocrTarget(platform.platform, platform.arch))
        throw new Error("Optional OCR archive target does not match the runner.");
      verifyOcrReceipt(ocr, readFileSync(ocrArchive));
      step("Pinned OCR runtime recognition and integrity", () =>
        run(
          "cargo",
          [
            "test",
            "--locked",
            "--release",
            "--manifest-path",
            "packages/light-ocr-backend/rust/Cargo.toml",
            "--target-dir",
            path.join(stage, "ocr-cargo"),
            "package::tests::installs_and_loads_a_verified_real_bundle_and_rejects_tampering",
            "--",
            "--ignored",
            "--exact",
          ],
          source,
          true,
          {
            BEST_AGENT_OCR_TEST_PACKAGE: ocrArchive,
            BEST_AGENT_OCR_TEST_ARCHIVE_SHA256: ocr.archiveSha256,
            BEST_AGENT_OCR_TEST_MANIFEST_SHA256: ocr.manifestSha256,
          },
        ),
      );
      step("Rust archive build", () =>
        run(
          "python",
          [
            "scripts/pack-cli-native.py",
            path.join(stage, "dist"),
            "--fetch-opentui",
            path.join(stage, "opentui"),
            "--target-dir",
            path.join(stage, "cargo"),
          ],
          source,
          true,
          {
            CARGO_NET_GIT_FETCH_WITH_CLI: "true",
            BEST_AGENT_OCR_ARCHIVE_SHA256: ocr.archiveSha256,
            BEST_AGENT_OCR_MANIFEST_SHA256: ocr.manifestSha256,
          },
        ),
      );
      const installed = step("Rust installed archive replay", () =>
        JSON.parse(
          run("python", ["apps/native-tui/tests/distribution.py", archive], source, false),
        ),
      );
      if (
        installed.sha256 !== digest(archive) ||
        installed.terminalBackend !== "opentui" ||
        installed.installedVersion !== request.version
      )
        throw new Error("Rust installed evidence does not match the archive.");
      const verifiedArchive = readFileSync(archive);
      if (createHash("sha256").update(verifiedArchive).digest("hex") !== installed.sha256)
        throw new Error("The Rust archive changed after installation verification.");
      const optional = path.join(stage, "dist", "optional", target);
      let decision;
      let assistant = Buffer.alloc(0);
      if (platform.platform === "darwin" && existsSync(path.join(optional, "pins.env"))) {
        assistant = readFileSync(path.join(optional, `best-agent-decision-1.0-${target}.tar.gz`));
        const sha256 = createHash("sha256").update(assistant).digest("hex");
        const pins = readFileSync(path.join(optional, "pins.env"), "utf8").split("\n");
        if (!pins.includes(`BEST_AGENT_DECISION_ARCHIVE_SHA256=${sha256}`) ||
            !assistant.length || assistant.length > 16 * 1024 * 1024)
          throw new Error("Invalid optional BestWay archive.");
        decision = { sha256, bytes: assistant.length };
      }
      const verifiedOcr = readFileSync(ocrArchive);
      verifyOcrReceipt(ocr, verifiedOcr);
      writeFileSync(
        path.join(output, `rust-${target}.archive.enc`),
        seal(Buffer.concat([verifiedArchive, verifiedOcr, assistant]), verificationKey),
      );
      writeFileSync(
        path.join(output, `rust-${target}.metadata.enc`),
        seal(
          Buffer.from(
            JSON.stringify({
              ...installed,
              sourceSha: request.sourceSha,
              version: request.version,
              target,
              ocr,
              decision,
            }),
          ),
          verificationKey,
        ),
      );
      console.log(`${target}: Rust installed archive startup passed.`);
      if (cacheKey && !existsSync(cache)) {
        try {
          // Leave application binaries and workspace crate fingerprints out of the cache.
          run("tar", [
            "-czf", "dependencies.tar.gz",
            "--exclude=best-agent-*", "--exclude=*best_agent_*",
            "--exclude=local-agent-*", "--exclude=*local_agent_*",
            "cargo", "ocr-cargo",
          ], stage);
          writeFileSync(cache, seal(readFileSync(compressed), cacheKey));
        } catch {
          rmSync(cache, { force: true });
          console.log("Skipping dependency cache save.");
        }
      }
    } catch (error) {
      appendFileSync(log, `${error.stack}\n`);
      throw new Error(`Rust verification failed for ${target}. See the encrypted diagnostics.`);
    } finally {
      if (existsSync(log)) {
        writeFileSync(
          path.join(output, `rust-${target}.log.enc`),
          seal(readFileSync(log), verificationKey),
        );
      }
    }
    return;
  }
  if (mode === "build") {
    requireTarget(target);
    requireVersion(request);
    const { name, archive, receipt } = pack(request, target);
    const record = path.join(output, `native-${target}.json`);
    writeFileSync(record, JSON.stringify(evidence(request, target, name, archive, receipt), null, 2));
    step("release upload", () =>
      gh([
        "release",
        "upload",
        request.tag,
        archive,
        `${archive}.sha256`,
        `${archive}.json`,
        record,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--clobber",
      ]),
    );
    if (existsSync(log))
      writeFileSync(path.join(output, `${target}.log.enc`), seal(readFileSync(log), key()));
    console.log(`${target}: standalone archive built and uploaded.`);
    return;
  }
  if (mode === "verify") {
    requireTarget(target);
    requireVersion(request);
    const { name, archive, receipt } = pack(request, target);
    const distribution = step("installed archive replay", () =>
      JSON.parse(run(python, ["apps/native-tui/tests/distribution.py", archive], source, false)),
    );
    if (distribution.sha256 !== receipt.archiveSha256 || distribution.terminalBackend !== "opentui")
      throw new Error("Installed evidence does not match the archive.");
    const record = evidence(request, target, name, archive, receipt, distribution);
    writeFileSync(
      path.join(output, `rust-${target}.archive.enc`),
      seal(readFileSync(archive), key()),
    );
    writeFileSync(
      path.join(output, `rust-${target}.metadata.enc`),
      seal(Buffer.from(JSON.stringify(record, null, 2)), key()),
    );
    if (existsSync(log)) {
      const sealed = seal(readFileSync(log), key());
      writeFileSync(path.join(output, `rust-${target}.log.enc`), sealed);
      writeFileSync(path.join(output, `${target}.log.enc`), sealed);
    }
    console.log(`${target}: installed archive replay passed.`);
    return;
  }
  if (mode === "assemble") {
    const downloads = path.join(output, "downloads");
    mkdirSync(downloads, { recursive: true });
    step("release assets", () =>
      gh([
        "release",
        "download",
        request.tag,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--clobber",
        "--dir",
        downloads,
      ]),
    );
    const accepted = [];
    for (const target of Object.keys(targets)) {
      const name = archiveName(request.version, target);
      const archive = path.join(downloads, name);
      const record = JSON.parse(
        readFileSync(path.join(downloads, `native-${target}.json`), "utf8"),
      );
      if (
        record.sourceSha !== request.sourceSha ||
        record.version !== request.version ||
        record.target !== target ||
        record.archive !== name ||
        record.archiveSha256 !== digest(archive) ||
        record.receipt?.archiveSha256 !== record.archiveSha256 ||
        record.receipt?.version !== request.version
      )
        throw new Error(`Artifact binding failed for ${target}.`);
      accepted.push({
        target,
        archive: name,
        archiveBytes: record.archiveBytes,
        archiveSha256: record.archiveSha256,
        binaryBytes: record.receipt.binaryBytes,
        binarySha256: record.receipt.binarySha256,
        installedPayloadBytes: record.receipt.installedPayloadBytes,
        rustCompiler: record.receipt.rustCompiler,
        rustTarget: record.receipt.rustTarget,
        openTuiRevision: record.receipt.openTuiRevision,
      });
    }
    const acceptance = {
      sourceRepository: request.sourceRepository,
      sourceSha: request.sourceSha,
      version: request.version,
      targets: accepted,
    };
    const acceptanceFile = path.join(output, "acceptance.json");
    writeFileSync(acceptanceFile, JSON.stringify(acceptance, null, 2) + "\n");
    const sums = [
      ...accepted.map((item) => [item.archiveSha256, item.archive]),
      [digest(acceptanceFile), "acceptance.json"],
    ];
    const sumsFile = path.join(output, "SHA256SUMS");
    writeFileSync(sumsFile, sums.map(([hash, name]) => `${hash}  ${name}`).join("\n") + "\n");
    step("acceptance upload", () =>
      gh([
        "release",
        "upload",
        request.tag,
        acceptanceFile,
        sumsFile,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--clobber",
      ]),
    );
    step("release publication", () =>
      gh([
        "release",
        "edit",
        request.tag,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--draft=false",
        "--prerelease",
      ]),
    );
    console.log(`${request.tag}: six-platform acceptance published.`);
    return;
  }
  throw new Error("Select request, prepare, checkout, gate, build, verify, assemble or decrypt.");
}

/** Seals whatever reached the private log so a failed run can still be diagnosed. */
function preserveFailureLog() {
  if (!existsSync(log)) return undefined;
  const name =
    mode === "build"
      ? `${target}.log.enc`
      : mode === "verify" || mode === "rust-verify"
        ? `rust-${target}.log.enc`
        : mode === "gate"
          ? "source-gate.log.enc"
          : mode === "assemble"
            ? "assemble.log.enc"
            : undefined;
  if (!name) return undefined;
  mkdirSync(output, { recursive: true });
  const sealed = seal(readFileSync(log), key());
  writeFileSync(path.join(output, name), sealed);
  if (mode === "verify") writeFileSync(path.join(output, `${target}.log.enc`), sealed);
  return name;
}

// `native-diagnostics.mjs` imports the envelope helpers from this module, so the driver only runs
// when this file is the process entry point.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    try {
      const name = preserveFailureLog();
      if (name) console.error(`Encrypted diagnostics: output/${name}`);
    } catch {
      console.error("Encrypted diagnostics could not be written; inspect this runner before retrying.");
    }
    process.exitCode = 1;
  });
}
