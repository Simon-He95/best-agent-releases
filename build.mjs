import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

// Long native replays keep a command deadline so a hung fixture fails the job instead of the runner.
const RUST_VERIFY_MS = 100 * 60_000;
const INTEL_RUST_VERIFY_MS = 105 * 60_000;
let rustVerificationDeadline;

function remainingVerificationTime() {
  if (rustVerificationDeadline === undefined) return undefined;
  return Math.max(1_000, rustVerificationDeadline - Date.now());
}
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
    const parallelReplays = target === "darwin-x64";
    rustVerificationDeadline =
      Date.now() + (parallelReplays ? INTEL_RUST_VERIFY_MS : RUST_VERIFY_MS);
    const verificationKey = key();
    if (!target || !/^[a-z0-9-]+$/u.test(target))
      throw new Error("Invalid Rust target identifier.");
    const stage = path.join(root, ".rust-verification");
    const conptyOutput = path.join(stage, "conpty");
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
      if (process.platform === "win32") {
        step("Windows native Chromium preview contracts", () => {
          const browser = path.join(
            process.env.ProgramFiles,
            "Google/Chrome/Application/chrome.exe",
          );
          if (!existsSync(browser)) throw new Error("Runner Google Chrome executable is missing.");
          const fileVersion =
            "(Get-Item -LiteralPath $env:BEST_AGENT_PREVIEW_TEST_BROWSER).VersionInfo.FileVersion";
          run(
            "pwsh",
            [
              "-NoProfile",
              "-NonInteractive",
              "-EncodedCommand",
              Buffer.from(
                `Write-Output ('Chromium file version: ' + ${fileVersion})`,
                "utf16le",
              ).toString("base64"),
            ],
            source,
            true,
            { BEST_AGENT_PREVIEW_TEST_BROWSER: browser },
          );
          run(
            "cargo",
            [
              "test",
              "--locked",
              "--release",
              "--manifest-path",
              "packages/artifact-preview/rust/Cargo.toml",
              "--lib",
              "--",
              "--ignored",
              "--test-threads=1",
              "--nocapture",
            ],
            source,
            true,
            {
              BEST_AGENT_PREVIEW_TEST_BROWSER: browser,
              CARGO_TARGET_DIR: path.join(stage, "cargo"),
            },
          );
        });
        step("Windows workspace text contracts", () =>
          run("cargo", [
            "test",
            "--locked",
            "--manifest-path",
            "packages/sandbox-host/native/read-helper/Cargo.toml",
            "--lib",
            "--test",
            "patch_worker",
            "--test",
            "external_workspace",
          ]),
        );
        step("Windows process owner contracts", () =>
          run("cargo", [
            "test",
            "--locked",
            "--manifest-path",
            "packages/external-process-service/rust/Cargo.toml",
            "--lib",
            "--test",
            "windows_process",
          ]),
        );
      } else {
        step("POSIX live process contracts", () =>
          run("cargo", [
            "test",
            "--locked",
            "--manifest-path",
            "packages/external-process-service/rust/Cargo.toml",
            "--test",
            "live",
            "--test",
            "service",
          ]),
        );
      }
      const installed = step("Rust installed archive replay", () =>
        JSON.parse(
          run("python", ["apps/native-tui/tests/distribution.py", archive], source, false),
        ),
      );
      if (
        installed.sha256 !== digest(archive) ||
        installed.terminalBackend !== "opentui" ||
        installed.installRecoveredInterruptedReplacement !== true ||
        installed.packagedProcessObserved !== true
      )
        throw new Error("Rust installed evidence does not match the archive.");
      let terminalReplay;
      let shellReplay;
      if (process.platform === "win32") {
        const { installStandalonePtyDriver } = await import(
          pathToFileURL(path.join(source, "scripts/tests/install-standalone-pty-driver.mjs"))
        );
        step("ConPTY fixture requirements", () => installStandalonePtyDriver(source, run));
        // The archive has already passed the exact member and checksum checks.
        run("python", ["-m", "zipfile", "-e", archive, stage]);
        const binary = path.join(stage, archiveName.slice(0, -4), "bin", "best-agent.exe");
        step("Rust ConPTY Light OCR plugin replay", () =>
          run("python", ["apps/native-tui/tests/local-ocr-plugin.py", binary, ocrArchive]),
        );
        step("Rust ConPTY retained Retry replay", () =>
          run("python", ["apps/native-tui/tests/retained-retry.py", binary]),
        );
        step("Rust ConPTY conversation history tools replay", () =>
          run("python", ["apps/native-tui/tests/history-tools.py", binary]),
        );
        step("Rust ConPTY clock and checklist replay", () =>
          run("python", ["apps/native-tui/tests/root-tools.py", binary]),
        );
        step("Rust ConPTY tool-managed TUI settings replay", () =>
          run("python", ["apps/native-tui/tests/tui-settings.py", binary]),
        );
        step("Rust ConPTY model Compact tool replay", () =>
          run("python", ["apps/native-tui/tests/compact-model-tools.py", binary]),
        );
        step("Rust ConPTY subagent clock and continuation replay", () =>
          run("python", ["apps/native-tui/tests/subagent-clock.py", binary]),
        );
        step("Rust ACP server replay", () =>
          run("python", ["apps/native-tui/tests/acp-server.py", binary]),
        );
        step("Rust ACP cancellation replay", () =>
          run("python", ["apps/native-tui/tests/acp-cancel.py", binary]),
        );
        step("Rust ACP ask_user replay", () =>
          run("python", ["apps/native-tui/tests/acp-ask-user.py", binary]),
        );
        step("Rust Server Code Mode replay", () =>
          run("python", ["apps/native-tui/tests/server-code-mode.py", binary]),
        );
        step("Rust TUI Revert replay", () =>
          run("python", ["apps/native-tui/tests/revert-tui.py", binary]),
        );
        step("Rust Server foreground exec replay", () =>
          run("python", ["apps/native-tui/tests/server-exec.py", binary]),
        );
        step("Rust Server background process replay", () =>
          run("python", ["apps/native-tui/tests/server-process.py", binary]),
        );
        step("Rust Server clock and checklist replay", () =>
          run("python", ["apps/native-tui/tests/server-task-tools.py", binary]),
        );
        step("Rust Server network replay", () =>
          run("python", ["apps/native-tui/tests/server-network.py", binary]),
        );
        step("Rust HTTP server replay", () =>
          run("python", ["apps/native-tui/tests/http-server.py", binary]),
        );
        step("Rust Server Compact window replay", () =>
          run("python", ["apps/native-tui/tests/server-window.py", binary]),
        );
        step("Rust Server product scope replay", () =>
          run("python", ["apps/native-tui/tests/product-scope.py", binary]),
        );
        const terminal = step("Rust ConPTY Markdown and Shell replay", () =>
          JSON.parse(
            run(
              process.execPath,
              [
                "scripts/tests/standalone-pty-smoke.mjs",
                "--rust",
                "--binary",
                binary,
                "--output",
                conptyOutput,
              ],
              source,
              false,
            ),
          ),
        );
        const expectedBinary = JSON.parse(readFileSync(`${archive}.json`, "utf8")).binarySha256;
        if (
          terminal.binarySha256 !== expectedBinary ||
          terminal.terminal !== "ConPTY" ||
          terminal.consoleClosedAfterNativeExit !== true ||
          terminal.exitCode !== 0 ||
          terminal.referenceDefinitionStayedHidden !== true ||
          terminal.liveThemeVerified !== true ||
          terminal.localShellVerified !== true ||
          terminal.conversationShellDeliveredOnce !== true ||
          terminal.pastePreviewVerified !== true ||
          terminal.modelReplies !== 3 ||
          terminal.attemptState !== "completed"
        )
          throw new Error("Rust ConPTY evidence does not match the installed binary.");
        const fullAccess = step("Rust ConPTY Full access replay", () =>
          JSON.parse(
            run(
              process.execPath,
              [
                "scripts/tests/standalone-pty-smoke.mjs",
                "--rust",
                "--full-access",
                "--binary",
                binary,
                "--output",
                path.join(stage, "conpty-full-access"),
              ],
              source,
              false,
            ),
          ),
        );
        if (
          fullAccess.binarySha256 !== expectedBinary ||
          fullAccess.terminal !== "ConPTY" ||
          fullAccess.consoleClosedAfterNativeExit !== true ||
          fullAccess.exitCode !== 0 ||
          fullAccess.outsideFileReadVerified !== true ||
          fullAccess.attemptState !== "completed"
        )
          throw new Error("Rust Full access ConPTY evidence does not match the installed binary.");
        step("Rust workspace patch replay", () =>
          run("python", ["apps/native-tui/tests/apply-patch.py", binary, "--plain"]),
        );
        step("Rust process tool replay", () =>
          run("python", ["apps/native-tui/tests/process-tools.py", binary, "--plain"]),
        );
        step("Rust piped memory write replay", () =>
          run("python", ["apps/native-tui/tests/memory-write.py", binary, "--plain"]),
        );
        step("Rust release policy admission", () =>
          run("python", ["apps/native-tui/tests/process-release.py", binary]),
        );
        step("Rust headless run replay", () =>
          run("python", ["apps/native-tui/tests/headless-run.py", binary]),
        );
        step("Rust workspace query replay", () =>
          run("python", ["apps/native-tui/tests/workspace-query-contract.py", binary]),
        );
        step("Rust Workflow Compact directory replay", () =>
          run("python", ["apps/native-tui/tests/workflow-compact-directory.py", binary]),
        );
        step("Rust Workflow graph window replay", () =>
          run("python", ["apps/native-tui/tests/graph-window.py", binary]),
        );
        step("Rust headless extension management replay", () =>
          run("python", ["apps/native-tui/tests/headless-extensions.py", binary]),
        );
        step("Rust configured MCP headless replay", () =>
          run("python", ["apps/native-tui/tests/configured-mcp.py", binary, "--headless"]),
        );
        step("Rust headless extension service replay", () =>
          run("python", ["apps/native-tui/tests/headless-extension-service.py", binary]),
        );
        step("Rust headless vision HTTPS replay", () =>
          run("python", ["apps/native-tui/tests/headless-vision.py", binary]),
        );
        step("Rust headless image generation HTTPS replay", () =>
          run("python", ["apps/native-tui/tests/image-generation.py", binary, "--headless"]),
        );
        step("Rust headless artifact text replay", () =>
          run("python", ["apps/native-tui/tests/artifact-text.py", binary, "--headless"]),
        );
        step("Rust unrestricted workspace replay", () =>
          run("python", ["apps/native-tui/tests/unrestricted-workspace.py", binary]),
        );
        step("Rust attempt evidence replay", () =>
          run("python", ["apps/native-tui/tests/attempt-evidence.py", binary]),
        );
        step("Rust headless child evidence replay", () =>
          run("python", ["apps/native-tui/tests/headless-child-evidence.py", binary]),
        );
        terminalReplay = "conpty-markdown-reference";
        shellReplay = "conpty-local-and-conversation-shell";
      } else {
        step("PTY fixture requirements", () =>
          run("python", ["-m", "pip", "install", "pyte==0.8.2", "wcwidth==0.2.13"]),
        );
        // The archive has already passed the exact member and checksum checks.
        run("tar", ["-xzf", archive, "-C", stage]);
        const binary = path.join(stage, archiveName.slice(0, -7), "bin", "best-agent");
        step("Rust PTY Light OCR plugin replay", () =>
          run("python", ["apps/native-tui/tests/local-ocr-plugin.py", binary, ocrArchive]),
        );
        await rustReplayGroup(
          [
            ["Rust ACP server replay", "acp-server"],
            ["Rust ACP cancellation replay", "acp-cancel"],
            [
              "Rust Server Code Mode replay",
              "server-code-mode",
              ...(process.platform === "darwin" ? ["--sandbox"] : []),
            ],
            ["Rust TUI Revert replay", "revert-tui"],
            ["Rust Server foreground exec replay", "server-exec"],
            ["Rust Server background process replay", "server-process"],
            ["Rust Server clock and checklist replay", "server-task-tools"],
            ["Rust Server network replay", "server-network"],
            ["Rust HTTP server replay", "http-server"],
            ["Rust Server Compact window replay", "server-window"],
            ["Rust Unix daemon replay", "unix-daemon"],
            ["Rust workspace query replay", "workspace-query-contract"],
            ["Rust configured MCP chat replay", "configured-mcp"],
            ["Rust Plan tool selection replay", "plan-mode"],
          ],
          binary,
          parallelReplays,
        );
        step("Rust ACP ask_user replay", () =>
          run("python", ["apps/native-tui/tests/acp-ask-user.py", binary]),
        );
        step("Rust PTY late reference replay", () =>
          run("python", ["apps/native-tui/tests/markdown-reference.py", binary]),
        );
        step("Rust PTY code, diagram and math replay", () =>
          run("python", ["apps/native-tui/tests/markdown-code-blocks.py", binary]),
        );
        step("Rust PTY strong streaming replay", () =>
          run("python", ["apps/native-tui/tests/markdown-strong-stream.py", binary]),
        );
        step("Rust PTY streaming reader viewport replay", () =>
          run("python", ["apps/native-tui/tests/markdown-stream-viewport.py", binary]),
        );
        step("Rust PTY local Shell replay", () =>
          run("python", ["apps/native-tui/tests/local-shell-terminal.py", binary]),
        );
        step("Rust PTY skills palette replay", () =>
          run("python", ["apps/native-tui/tests/skills-terminal.py", binary]),
        );
        step("Rust PTY skills send replay", () =>
          run("python", ["apps/native-tui/tests/skills-send.py", binary]),
        );
        step("Rust PTY conversation Shell replay", () =>
          run("python", ["apps/native-tui/tests/conversation-shell-terminal.py", binary]),
        );
        step("Rust PTY interactive entry replay", () =>
          run("python", ["apps/native-tui/tests/interactive-start.py", binary]),
        );
        step("Rust PTY composer steering replay", () =>
          run("python", ["apps/native-tui/tests/direct-steering.py", binary]),
        );
        step("Rust PTY queue controls replay", () =>
          run("python", ["apps/native-tui/tests/queue-controls.py", binary]),
        );
        step("Rust PTY prompt history replay", () =>
          run("python", ["apps/native-tui/tests/prompt-history.py", binary]),
        );
        step("Rust PTY model selection replay", () =>
          run("python", ["apps/native-tui/tests/model-selection.py", binary]),
        );
        step("Rust PTY model reasoning effort replay", () =>
          run("python", ["apps/native-tui/tests/model-effort.py", binary]),
        );
        step("Rust PTY paste edit replay", () =>
          run("python", ["apps/native-tui/tests/paste-edit.py", binary]),
        );
        step("Rust PTY reported context gauge replay", () =>
          run("python", ["apps/native-tui/tests/context-gauge.py", binary]),
        );
        step("Rust PTY thread fork replay", () =>
          run("python", ["apps/native-tui/tests/thread-fork.py", binary]),
        );
        step("Rust PTY side question replay", () =>
          run("python", ["apps/native-tui/tests/side-question.py", binary]),
        );
        step("Rust PTY saved thread lifecycle replay", () =>
          run("python", ["apps/native-tui/tests/thread-rename.py", binary]),
        );
        step("Rust PTY unattributed memory epoch deletion replay", () =>
          run("python", ["apps/native-tui/tests/thread-delete-legacy-memory.py", binary]),
        );
        step("Rust PTY retained Retry replay", () =>
          run("python", ["apps/native-tui/tests/retained-retry.py", binary]),
        );
        step("Rust PTY blocked image stage replay", () =>
          run("python", ["apps/native-tui/tests/image-stage-blocked.py", binary]),
        );
        step("Rust PTY conversation history tools replay", () =>
          run("python", ["apps/native-tui/tests/history-tools.py", binary]),
        );
        step("Rust PTY clock and checklist replay", () =>
          run("python", ["apps/native-tui/tests/root-tools.py", binary]),
        );
        step("Rust PTY tool-managed TUI settings replay", () =>
          run("python", ["apps/native-tui/tests/tui-settings.py", binary]),
        );
        step("Rust PTY notification routing and terminal effects replay", () =>
          run("python", ["apps/native-tui/tests/notifications.py", binary]),
        );
        step("Rust PTY subagent clock and continuation replay", () =>
          run("python", ["apps/native-tui/tests/subagent-clock.py", binary]),
        );
        step("Rust PTY alternate subagent model replay", () =>
          run("python", ["apps/native-tui/tests/subagent-models.py", binary]),
        );
        step("Rust PTY memory write replay", () =>
          run("python", ["apps/native-tui/tests/memory-write.py", binary]),
        );
        step("Rust PTY automatic memory replay", () =>
          run("python", ["apps/native-tui/tests/automatic-memory.py", binary]),
        );
        step("Rust PTY bounded history replay", () =>
          run("python", ["apps/native-tui/tests/history-budget.py", binary]),
        );
        step("Rust PTY timeline paging and jump replay", () =>
          run("python", ["apps/native-tui/tests/timeline.py", binary]),
        );
        step("Rust PTY live theme replay", () =>
          run("python", ["apps/native-tui/tests/theme-terminal.py", binary]),
        );
        step("Rust PTY saved keyboard settings replay", () =>
          run("python", ["apps/native-tui/tests/shortcuts.py", binary]),
        );
        step("Rust PTY terminal modes replay", () =>
          run("python", ["apps/native-tui/tests/terminal-modes.py", binary]),
        );
        step("Rust PTY Ctrl+C confirmation replay", () =>
          run("python", ["apps/native-tui/tests/quit-confirmation.py", binary]),
        );
        step("Rust PTY user instruction replay", () =>
          run("python", ["apps/native-tui/tests/user-instructions.py", binary]),
        );
        step("Rust PTY model question replay", () =>
          run("python", ["apps/native-tui/tests/ask-user.py", binary]),
        );
        step("Rust PTY interrupted history replay", () =>
          run("python", ["apps/native-tui/tests/interrupt-history.py", binary]),
        );
        if (process.platform === "darwin") {
          step("Rust sandboxed tool approval replay", () =>
            run("python", ["apps/native-tui/tests/tool-approval.py", binary]),
          );
          step("Rust sandboxed automatic approval replay", () =>
            run("python", ["apps/native-tui/tests/automatic-approval.py", binary]),
          );
          step("Rust sandboxed approval settings replay", () =>
            run("python", ["apps/native-tui/tests/approval-settings.py", binary]),
          );
          step("Rust Full access settings replay", () =>
            run("python", ["apps/native-tui/tests/full-access-settings.py", binary]),
          );
          step("Rust default workspace permission replay", () =>
            run("python", ["apps/native-tui/tests/full-access.py", binary, "--settings"]),
          );
          step("Rust idle permission defaults replay", () =>
            run("python", ["apps/native-tui/tests/full-access.py", binary, "--idle-settings"]),
          );
          step("Rust sandboxed child authorization replay", () =>
            run("python", ["apps/native-tui/tests/subagent-permissions.py", binary]),
          );
        }
        step("Rust PTY automation management replay", () =>
          run("python", ["apps/native-tui/tests/automations.py", binary]),
        );
        step("Rust PTY automation dispatch replay", () =>
          run("python", ["apps/native-tui/tests/automation-dispatch.py", binary]),
        );
        step("Rust PTY MCP diagnostics replay", () =>
          run("python", ["apps/native-tui/tests/mcp-settings.py", binary]),
        );
        step("Rust PTY Nowledge MCP replay", () =>
          run("python", ["apps/native-tui/tests/nowledge-tools.py", binary]),
        );
        step("Rust PTY web search HTTPS replay", () =>
          run("python", ["apps/native-tui/tests/network-search.py", binary]),
        );
        step("Rust PTY web fetch HTTPS replay", () =>
          run("python", ["apps/native-tui/tests/web-fetch.py", binary]),
        );
        step("Rust PTY visual Provider HTTPS replay", () =>
          run("python", ["apps/native-tui/tests/vision.py", binary]),
        );
        step("Rust PTY and headless image generation HTTPS replay", () =>
          run("python", ["apps/native-tui/tests/image-generation.py", binary]),
        );
        step("Rust PTY and headless artifact text replay", () =>
          run("python", ["apps/native-tui/tests/artifact-text.py", binary]),
        );
        step("Rust PTY document attachment replay", () =>
          run("python", ["apps/native-tui/tests/document-attachment.py", binary]),
        );
        step("Rust PTY model workflow tool replay", () =>
          run("python", ["apps/native-tui/tests/opentui-workflow-tools.py", binary]),
        );
        step("Rust PTY model Compact tool replay", () =>
          run("python", ["apps/native-tui/tests/compact-model-tools.py", binary]),
        );
        step("Rust PTY and piped thread orchestration replay", () =>
          run("python", ["apps/native-tui/tests/thread-tools.py", binary]),
        );
        step("Rust PTY thread completion delivery replay", () =>
          run("python", ["apps/native-tui/tests/thread-terminal-wake.py", binary]),
        );
        step("Rust PTY subagent completion delivery replay", () =>
          run("python", ["apps/native-tui/tests/subagent-completion.py", binary]),
        );
        step("Rust PTY activity grouping replay", () =>
          run("python", ["apps/native-tui/tests/activity-group.py", binary]),
        );
        step("Rust PTY subagent concurrency settings replay", () =>
          run("python", ["apps/native-tui/tests/subagent-capacity.py", binary]),
        );
        step("Rust PTY changed file opener replay", () =>
          run("python", ["apps/native-tui/tests/files-open.py", binary]),
        );
        step("Rust PTY saved worktree replay", () =>
          run("python", ["apps/native-tui/tests/worktree-resume.py", binary]),
        );
        step("Rust PTY patch replay", () =>
          run("python", ["apps/native-tui/tests/apply-patch.py", binary]),
        );
        step("Rust PTY process tool replay", () =>
          run("python", ["apps/native-tui/tests/process-tools.py", binary]),
        );
        if (process.platform === "darwin") {
          step("Rust PTY sandboxed process replay", () =>
            run("python", ["apps/native-tui/tests/process-tools.py", binary, "--sandbox"]),
          );
        }
        step("Rust PTY release policy replay", () =>
          run("python", ["apps/native-tui/tests/process-release.py", binary]),
        );
        step("Rust PTY process wake replay", () =>
          run("python", ["apps/native-tui/tests/process-wake.py", binary]),
        );
        step("Rust PTY process wake after Session replacement", () =>
          run("python", ["apps/native-tui/tests/process-wake.py", binary, "--rebind"]),
        );
        await rustReplayGroup(
          [
            ["Rust headless run replay", "headless-run"],
            ["Rust Workflow Compact directory replay", "workflow-compact-directory"],
            ["Rust Workflow graph window replay", "graph-window"],
            ["Rust headless extension management replay", "headless-extensions"],
            ["Rust headless extension service replay", "headless-extension-service"],
            ["Rust headless vision HTTPS replay", "headless-vision"],
            ["Rust headless process release replay", "process-release", "--headless"],
            ["Rust unrestricted workspace replay", "unrestricted-workspace"],
            ["Rust Full access terminal replay", "full-access"],
            ["Rust attempt evidence replay", "attempt-evidence"],
            ["Rust headless child evidence replay", "headless-child-evidence"],
          ],
          binary,
          parallelReplays,
        );
        terminalReplay = "pty-markdown-reference";
        shellReplay = "pty-local-and-conversation-shell";
      }
      const verifiedArchive = readFileSync(archive);
      if (createHash("sha256").update(verifiedArchive).digest("hex") !== installed.sha256)
        throw new Error("The Rust archive changed after installation verification.");
      const verifiedOcr = readFileSync(ocrArchive);
      verifyOcrReceipt(ocr, verifiedOcr);
      writeFileSync(
        path.join(output, `rust-${target}.archive.enc`),
        seal(Buffer.concat([verifiedArchive, verifiedOcr]), verificationKey),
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
              terminalReplay,
              shellReplay,
              ocr: {
                ...ocr,
                replay: process.platform === "win32" ? "conpty-local-ocr" : "pty-local-ocr",
                imageAndPdfRecognized: true,
              },
            }),
          ),
          verificationKey,
        ),
      );
      console.log(`${target}: Rust installed archive and ${terminalReplay} passed.`);
    } catch (error) {
      appendFileSync(log, `${error.stack}\n`);
      if (Date.now() >= rustVerificationDeadline)
        console.error(`${target}: Rust verification reached its command deadline.`);
      throw new Error(`Rust verification failed for ${target}. See the encrypted diagnostics.`);
    } finally {
      for (const name of ["terminal.ansi", "requests.json", "receipt.json"]) {
        const file = path.join(conptyOutput, name);
        if (existsSync(file))
          appendFileSync(log, Buffer.concat([Buffer.from(`\n${name}\n`), readFileSync(file)]));
      }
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

async function rustReplayGroup(cases, binary, parallel) {
  if (!parallel) {
    for (const [label, script, ...args] of cases)
      step(label, () => run("python", [`apps/native-tui/tests/${script}.py`, binary, ...args]));
    return;
  }
  const directory = mkdtempSync(path.join(tmpdir(), "native-replay-"));
  let next = 0;
  let failed = false;
  async function worker() {
    while (!failed && next < cases.length) {
      const index = next++;
      const [label, script, ...args] = cases[index];
      const started = Date.now();
      const receipt = path.join(directory, `${index}.log`);
      const fd = openSync(receipt, "w", 0o600);
      console.log(`Rust verification: ${label}`);
      try {
        const remainingMs = remainingVerificationTime();
        await new Promise((resolve, reject) => {
          const child = spawn("python", [`apps/native-tui/tests/${script}.py`, binary, ...args], {
            cwd: source,
            env: childEnvironment("python"),
            stdio: ["ignore", fd, fd],
            timeout: remainingMs,
            killSignal: "SIGKILL",
          });
          child.once("error", reject);
          child.once("close", (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(`python exited with ${signal ?? code}`));
          });
        });
      } catch (error) {
        failed = true;
        throw new Error(`${label}: ${error.message}`);
      } finally {
        closeSync(fd);
        appendFileSync(log, `\n${label}\n`);
        appendFileSync(log, readFileSync(receipt));
        console.log(`Rust verification elapsed: ${label} (${Date.now() - started} ms)`);
      }
    }
  }
  try {
    const workers = await Promise.allSettled([worker(), worker()]);
    const failure = workers.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
