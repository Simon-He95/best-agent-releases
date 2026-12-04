import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  readdirSync,
  rmSync,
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

const root = process.cwd();
const source = path.join(root, "source");
const output = path.join(root, "output");
const log = path.join(process.env.RUNNER_TEMP || root, "private-build.log");

// Leave time for checkout, setup and encrypted artifact upload in the 120-minute job.
const RUST_VERIFY_MS = 82 * 60_000;
const INTEL_RUST_VERIFY_MS = 105 * 60_000;
let rustVerificationDeadline;

function remainingVerificationTime() {
  const remainingMs =
    rustVerificationDeadline === undefined ? undefined : rustVerificationDeadline - Date.now();
  if (remainingMs !== undefined && remainingMs <= 0)
    throw new Error("Rust verification command deadline exceeded.");
  return remainingMs;
}

function childEnvironment(command, extraEnvironment = {}) {
  const env = { ...process.env, ...extraEnvironment };
  if (command !== "gh") delete env.GH_TOKEN;
  delete env.BUILD_ENCRYPTION_KEY;
  delete env.SOURCE_SSH_KEY;
  delete env.RUST_CLASSIC_SSH_KEY;
  return env;
}

function run(command, args, cwd = source, privateOutput = true, extraEnvironment = {}) {
  const remainingMs = remainingVerificationTime();
  const fd = privateOutput ? openSync(log, "a") : undefined;
  const result = spawnSync(command, args, {
    cwd,
    env: childEnvironment(command, extraEnvironment),
    shell: process.platform === "win32" && command !== "gh" && command !== process.execPath,
    stdio: privateOutput ? ["ignore", fd, fd] : ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    ...(remainingMs === undefined ? {} : { timeout: remainingMs, killSignal: "SIGKILL" }),
  });
  if (fd !== undefined) closeSync(fd);
  if (command === process.execPath) {
    appendFileSync(
      log,
      `${JSON.stringify({ command, nodeVersion: process.version, pid: result.pid, status: result.status, signal: result.signal, spawnError: result.error?.message })}\n`,
    );
  }
  if (result.error || result.status !== 0) {
    if (result.error) appendFileSync(log, `${result.error.stack}\n`);
    if (!privateOutput) appendFileSync(log, `${result.stdout || ""}${result.stderr || ""}`);
    // Name the package-manager subcommand; its arguments stay in the encrypted log.
    const step = command === "pnpm" || command === "corepack" ? ` ${args[0] ?? ""}` : "";
    if (result.error?.code === "ETIMEDOUT")
      throw new Error(
        `${command}${step} exceeded the Rust verification deadline; diagnostics are encrypted.`,
      );
    throw new Error(
      `${command}${step} failed (exit ${result.status ?? "spawn"}); diagnostics are encrypted.`,
    );
  }
  return result.stdout;
}

function gh(args) {
  return run("gh", args, root, false);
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

/** Reports the stage without exposing the command output. */
function step(label, action) {
  const started = Date.now();
  const verifyingRust = rustVerificationDeadline !== undefined;
  if (verifyingRust) console.log(`Rust verification: ${label}`);
  try {
    return action();
  } catch (error) {
    throw new Error(`${label}: ${error.message}`);
  } finally {
    if (verifyingRust)
      console.log(`Rust verification elapsed: ${label} (${Date.now() - started} ms)`);
  }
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

/** Runs a fixed cohort and names the failing entry by its position, never by its private path. */
const ANSI_ESCAPE = new RegExp(String.raw`\u001b\[[0-9;]*m`, "gu");
function cohort(label, files, args = []) {
  const start = existsSync(log) ? statSync(log).size : 0;
  try {
    run("pnpm", ["exec", "vitest", "run", ...files, ...args]);
  } catch (error) {
    const added = existsSync(log)
      ? readFileSync(log).subarray(start).toString("utf8").replace(ANSI_ESCAPE, "")
      : "";
    const failed = files
      .map((file, index) =>
        new RegExp(`FAIL\\s+${escapeRegExp(file)}`, "u").test(added) ? index : -1,
      )
      .filter((index) => index !== -1);
    const detail = failed.length === 0 ? "unknown item" : `item ${failed.join(", ")}`;
    throw new Error(`${label} failed (${detail}); ${error.message}`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, (character) => `\\${character}`);
}

/** The last acceptance section written to the private log, which is a public phase name. */
function lastSectionLabel() {
  if (!existsSync(log)) return undefined;
  const lines = readFileSync(log, "utf8").trimEnd().split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (
      /^(?:Complete source gate|Native .+ acceptance|Native .+ cohort|Paired TUI layout computation)$/u.test(
        line,
      )
    )
      return line;
  }
  return undefined;
}

function key() {
  const value = Buffer.from(process.env.BUILD_ENCRYPTION_KEY || "", "base64");
  if (value.length !== 32)
    throw new Error("BUILD_ENCRYPTION_KEY must contain a 32-byte base64 key.");
  return value;
}

function digest(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function install() {
  run("corepack", ["enable"]);
  run("corepack", ["install"]);
  run("pnpm", ["install", "--frozen-lockfile"]);
}

function upload(request, files) {
  gh([
    "release",
    "upload",
    request.tag,
    ...files,
    "--repo",
    process.env.GITHUB_REPOSITORY,
    "--clobber",
  ]);
}

async function main() {
  const [mode, target, destination] = process.argv.slice(2);
  if (mode === "decrypt") {
    writeFileSync(destination, unseal(readFileSync(target), key()), { mode: 0o600 });
    return;
  }
  const request = readRequest(path.join(root, "build-request.json"));
  if (mode === "request") {
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${request.sourceSha}\ntag=${request.tag}\n`);
    return;
  }
  mkdirSync(output, { recursive: true });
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
        JSON.parse(readFileSync(path.join(source, "apps/cli/package.json"))).version !==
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
        step("Rust PTY retained Retry replay", () =>
          run("python", ["apps/native-tui/tests/retained-retry.py", binary]),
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
  if (mode === "prepare") {
    const view = spawnSync(
      "gh",
      [
        "release",
        "view",
        request.tag,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--json",
        "isDraft",
      ],
      { encoding: "utf8" },
    );
    if (view.status === 0) {
      if (!JSON.parse(view.stdout).isDraft)
        throw new Error(
          "This source commit already has a published distribution; refusing to replace it.",
        );
    } else {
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
        "Six-platform standalone binaries and npm tarballs. npm registry publication is disabled. Acceptance pending.",
      ]);
    }
    return;
  }
  let published = false;
  try {
    if (mode === "checkout") {
      checkoutPrivate(
        request.sourceRepository,
        request.sourceSha,
        source,
        process.env.SOURCE_SSH_KEY,
        true,
      );
      return;
    }
    install();
    if (mode === "gate") {
      // The source gate has a runner of its own so the six-platform build does not wait for it.
      // It runs the same serial gate the merge requires: sharding this suite on the three-core
      // macOS runner starved its timing tests, so the job stays within the two-worker budget.
      appendFileSync(log, "\nComplete source gate on the native macOS runner\n");
      run("pnpm", ["typecheck"]);
      run("pnpm", ["lint"]);
      run("pnpm", ["format:check"]);
      run("pnpm", ["test"]);
      return;
    }
    const { cliSeaTargets } = await import(
      pathToFileURL(path.join(source, "scripts/cli-sea-targets.mjs"))
    );
    if (
      JSON.parse(readFileSync(path.join(source, "apps/cli/package.json"))).version !==
      request.version
    )
      throw new Error("Source version does not match request.");
    if (mode === "build") {
      const platform = cliSeaTargets.find((item) => item.id === target);
      if (!platform || platform.platform !== process.platform || platform.arch !== process.arch)
        throw new Error("Runner does not match requested target.");
      console.log(`Building and exercising ${target} with Node absent and unusable.`);
      if (platform.platform === "win32") {
        run("node", ["scripts/build-cpu-supervisor.mjs"]);
        const probe = spawnSync(
          path.join(source, "apps/cli/dist/cpu-supervisor.exe"),
          ["--probe"],
          { encoding: "utf8", windowsHide: true },
        );
        appendFileSync(
          log,
          `${JSON.stringify({ probeExit: probe.status, probeStdout: probe.stdout, probeStderr: probe.stderr, probeError: probe.error?.message })}\n`,
        );
        if (probe.error || probe.status !== 0 || probe.stdout !== "cpu-supervisor-v2\n")
          throw new Error(
            "Native CPU supervisor probe preflight failed; diagnostics are encrypted.",
          );
        console.log(`${target}: native CPU supervisor preflight passed.`);
      }
      run("pnpm", ["pack:tui"]);
      if (/^Error: AttachConsole failed\r?$/m.test(readFileSync(log, "utf8")))
        throw new Error("ConPTY cleanup emitted an exception; diagnostics are encrypted.");
      appendFileSync(log, "\nNative Code Mode standalone acceptance\n");
      process.env.BEST_AGENT_CODE_MODE_BINARY = path.join(
        source,
        ".tmp/sea",
        target,
        platform.binary,
      );
      try {
        step("native Code Mode success", () =>
          run("node", ["test/native-code-mode.mjs", "success"]),
        );
        step("native Code Mode failure", () =>
          run("node", ["test/native-code-mode.mjs", "failure"]),
        );
      } finally {
        delete process.env.BEST_AGENT_CODE_MODE_BINARY;
      }
      appendFileSync(log, "\nNative headless extension acceptance\n");
      cohort(
        "native extension cohort",
        [
          "apps/cli/test/extension-artifacts.test.ts",
          "apps/cli/test/extension-work.test.ts",
          "apps/cli/test/extension-service-submit.test.ts",
          "apps/cli/test/headless-extensions.test.ts",
          "packages/v3-thread-store/tests/extension-source.test.ts",
        ],
        ["--maxWorkers=1", "--reporter=verbose"],
      );
      process.env.BEST_AGENT_EXTENSION_BINARY = path.join(
        source,
        ".tmp/sea",
        target,
        platform.binary,
      );
      try {
        cohort(
          "native extension binary cohort",
          ["apps/cli/test/headless-extensions.test.ts"],
          ["--maxWorkers=1", "--reporter=verbose"],
        );
      } finally {
        delete process.env.BEST_AGENT_EXTENSION_BINARY;
      }
      appendFileSync(log, "\nNative platform regression cohort\n");
      cohort(
        "native platform cohort",
        [
          "apps/cli/src/tui-process",
          "apps/cli/test/v3-tui-process-isolation.test.ts",
          "apps/cli/src/product-slices/tui-turn-application.test.ts",
          "apps/cli/src/dimsdk/core/store/native-stream-runner.test.ts",
          "apps/cli/src/dimsdk/core/store/send-loop.test.ts",
          "apps/cli/src/dimsdk/core/store/attach-active-turn.test.ts",
          "apps/cli/src/dimsdk/core/store/interrupted-terminal-follower.test.ts",
          "packages/render-core/src/ui/theme/resolution.test.ts",
          "apps/cli/src/dimsdk/pages/ChatPage/components/chat-bottom-panel-shell.test.ts",
          "packages/render-core/src/ui/theme/color-contrast.test.ts",
          "packages/render-core/src/ui/chat/row-identity.test.ts",
          "packages/render-core/src/ui/chat/layout-model.test.ts",
          "apps/cli/test/v3-tui-transcript-layout-performance.test.ts",
          "apps/cli/test/tui-cpu-pressure.test.ts",
          "apps/cli/test/tui-cpu-drain.test.ts",
          "apps/cli/test/tui-cpu-startup-seats.test.ts",
          "apps/cli/test/tui-cpu-feedback.test.ts",
          "apps/cli/test/tui-cpu-seat-directory.test.ts",
          "apps/cli/src/worktree-application-service.test.ts",
          "apps/cli/test/v3-tui-worktree.test.ts",
          "apps/cli/src/dimsdk/core/home-shell-mode.integration.test.ts",
          "apps/cli/src/dimsdk/core/worktree-settings.test.ts",
          "apps/cli/src/dimsdk/pages/HomePage/logic/prompt-layout.test.ts",
          "packages/model-binding-ai-sdk/tests/input-window.test.ts",
          "packages/model-binding-ai-sdk/tests/tool-text-budget.test.ts",
          "packages/model-binding-ai-sdk/tests/tool-call-wire-boundaries.test.ts",
        ],
        ["--maxWorkers=1", "--minWorkers=1", "--reporter=verbose"],
      );
      appendFileSync(log, "\nNative MCP regression cohort\n");
      appendFileSync(
        log,
        `${JSON.stringify({ vitestVersion: JSON.parse(readFileSync(path.join(source, "node_modules/vitest/package.json"), "utf8")).version })}\n`,
      );
      run(process.execPath, [
        "--report-on-fatalerror",
        "--report-uncaught-exception",
        "--report-exclude-env",
        "--report-filename=stderr",
        path.join(source, "node_modules/vitest/vitest.mjs"),
        "run",
        "apps/cli/src/dimsdk/mcp/transport.integration.test.ts",
        "apps/cli/src/dimsdk/mcp/index.test.ts",
        "packages/mcp-application/tests",
        "packages/mcp-bindings/tests",
        "--pool=threads",
        "--poolOptions.threads.execArgv=--report-exclude-env",
        "--poolOptions.threads.execArgv=--report-uncaught-exception",
        "--maxWorkers=1",
        "--minWorkers=1",
        "--reporter=verbose",
      ]);
      appendFileSync(log, "\nNative lease/ledger regression cohort\n");
      cohort(
        "native lease/ledger cohort",
        [
          "packages/v3-thread-store/tests/thread-write-epoch.test.ts",
          "apps/cli/test/v3-workflow-graph-ledger.test.ts",
        ],
        ["--maxWorkers=1", "--minWorkers=1", "--reporter=verbose"],
      );
      appendFileSync(log, "\nPaired TUI layout computation\n");
      run(process.execPath, ["scripts/experiments/tui-rust-ts/bench.mjs", "prepare-node"]);
      run(process.execPath, ["scripts/experiments/tui-rust-ts/bench.mjs", "verify-node"]);
      run(process.execPath, ["scripts/experiments/tui-rust-ts/bench.mjs", "campaign-node", "3"]);
      const tuiLayout = JSON.parse(
        readFileSync(path.join(source, ".tmp/tui-rust-ts/campaign-node.json"), "utf8"),
      );
      appendFileSync(log, `TUI_LAYOUT_RECEIPT ${JSON.stringify({ target, ...tuiLayout })}\n`);
      run("node", ["scripts/experiments/rust-boundaries/bench.mjs", "prepare-node"]);
      const textSemanticsFile = path.join(source, ".tmp/rust-boundaries/text-semantics.json");
      const textResourcesFile = path.join(source, ".tmp/rust-boundaries/text-resources.json");
      run("node", [
        "scripts/experiments/rust-boundaries/bench.mjs",
        "verify-node",
        "nodeFast",
        "text-small",
        textSemanticsFile,
      ]);
      run("node", [
        "scripts/experiments/rust-boundaries/bench.mjs",
        "campaign-node",
        "3",
        "40",
        textResourcesFile,
      ]);
      const textEstimator = {
        status: "passed",
        semantics: JSON.parse(readFileSync(textSemanticsFile, "utf8")),
        ...JSON.parse(readFileSync(textResourcesFile, "utf8")),
      };
      const dir = path.join(source, ".tmp/sea", target);
      const name = `best-agent-${request.version}-${target}.${platform.platform === "win32" ? "zip" : "tar.gz"}`;
      const archive = path.join(dir, name);
      let nativeReadHelper;
      let resourcePairs;
      let nativeLargeReads;
      let largeReadResources;
      let readRegressionResources;
      let readCopyResources;
      if (platform.platform !== "win32") {
        process.env.RUST_READ_HELPER = path.join(source, "apps/cli/dist/workspace-read-helper");
        try {
          cohort(
            "native read-helper cohort",
            ["packages/sandbox-host/tests/rust-read-helper.test.ts"],
            ["--maxWorkers=1", "--minWorkers=1"],
          );
        } finally {
          delete process.env.RUST_READ_HELPER;
        }
        const installed = path.join(source, ".tmp/native-helper-installed");
        mkdirSync(installed, { recursive: true });
        run("tar", ["-xzf", archive, "-C", installed]);
        const capture = path.join(dir, "native-helper-installed.json");
        run("node", [
          "scripts/experiments/rust-read-helper/installed.mjs",
          path.join(installed, `best-agent-${request.version}-${target}`, "bin", platform.binary),
          "-",
          capture,
        ]);
        const largeInstalled = path.join(dir, "large-read-installed.json");
        const largeBridge = path.join(dir, "large-read-bridge.json");
        run("node", [
          "scripts/experiments/rust-boundaries/installed-large.mjs",
          path.join(installed, `best-agent-${request.version}-${target}`, "bin", platform.binary),
          "-",
          largeInstalled,
        ]);
        run("node", [
          "scripts/experiments/rust-boundaries/installed-large.mjs",
          "bridge",
          "-",
          largeBridge,
        ]);
        nativeLargeReads = {
          installed: JSON.parse(readFileSync(largeInstalled, "utf8")).verification,
          bridge: JSON.parse(readFileSync(largeBridge, "utf8")).verification,
        };
        const largeMeasurements = path.join(dir, "large-read-resources.jsonl");
        process.env.BENCH_WORKLOADS = "full-small,full-unicode,full-escaped,bytes-binaryLimit";
        try {
          run("python3", [
            "-c",
            "import subprocess,sys; f=open(sys.argv[1],'w'); subprocess.run(['python3',sys.argv[2],'3','40'],stdout=f,check=True)",
            largeMeasurements,
            platform.platform === "darwin"
              ? "scripts/experiments/rust-boundaries/resources.py"
              : "scripts/experiments/rust-boundaries/linux-resources.py",
          ]);
        } finally {
          delete process.env.BENCH_WORKLOADS;
        }
        largeReadResources = readFileSync(largeMeasurements, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.arm);
        if (largeReadResources.length !== 24)
          throw new Error("Incomplete large-read resource campaign.");
        for (const workload of new Set(largeReadResources.map((row) => row.workload))) {
          if (
            new Set(
              largeReadResources
                .filter((row) => row.workload === workload)
                .map((row) => row.first.resultHash),
            ).size !== 1
          )
            throw new Error(`Large-read reports differ for ${workload}.`);
        }
        // Build the exact current source with only the read-range writer restored
        // to its prior form, so runner measurements isolate the proposed change.
        // Keep the baseline at the helper's relative depth so the helper's
        // ../../../capability-apply-patch path dependency still resolves.
        const helperDir = path.join(source, "packages/sandbox-host/native/read-helper");
        const baselineDir = path.join(helperDir, "..", "read-regression-baseline");
        mkdirSync(baselineDir, { recursive: true });
        for (const file of ["Cargo.toml", "Cargo.lock"])
          copyFileSync(path.join(helperDir, file), path.join(baselineDir, file));
        cpSync(path.join(helperDir, "src"), path.join(baselineDir, "src"), { recursive: true });
        const helperSource = readFileSync(path.join(helperDir, "src/main.rs"), "utf8");
        const candidateWriter = `        if args[2] == "read-range" && report.get("residentError").is_none() {
            let mut output = io::BufWriter::new(io::stdout().lock());
            serde_json::to_writer(&mut output, &report).unwrap();
            output.flush().unwrap();
        } else {
            serde_json::to_writer(io::stdout().lock(), &report).unwrap();
        }`;
        if (helperSource.split(candidateWriter).length !== 2)
          throw new Error("Cannot isolate the prior read-range writer.");
        writeFileSync(
          path.join(baselineDir, "src/main.rs"),
          helperSource.replace(
            candidateWriter,
            "        serde_json::to_writer(io::stdout().lock(), &report).unwrap();",
          ),
        );
        run("cargo", [
          "build",
          "--release",
          "--locked",
          "--manifest-path",
          path.join(baselineDir, "Cargo.toml"),
        ]);
        const regressionMeasurements = path.join(dir, "read-regressions.jsonl");
        process.env.BENCH_BASELINE_HELPER = path.join(
          baselineDir,
          "target/release/best-agent-workspace-read-helper",
        );
        process.env.BENCH_ARMS = "rust-baseline,rust";
        process.env.BENCH_WORKLOADS = "full-small,full-unicode,full-escaped,bytes-binaryLimit";
        try {
          run("python3", [
            "-c",
            "import subprocess,sys; f=open(sys.argv[1],'w'); subprocess.run(['python3',sys.argv[2],'3','40'],stdout=f,check=True)",
            regressionMeasurements,
            platform.platform === "darwin"
              ? "scripts/experiments/rust-boundaries/resources.py"
              : "scripts/experiments/rust-boundaries/linux-resources.py",
          ]);
        } finally {
          delete process.env.BENCH_BASELINE_HELPER;
          delete process.env.BENCH_ARMS;
          delete process.env.BENCH_WORKLOADS;
        }
        readRegressionResources = readFileSync(regressionMeasurements, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.arm);
        if (readRegressionResources.length !== 24)
          throw new Error("Incomplete current-vs-candidate resource campaign.");
        for (const workload of new Set(readRegressionResources.map((row) => row.workload))) {
          if (
            new Set(
              readRegressionResources
                .filter((row) => row.workload === workload)
                .map((row) => row.first.resultHash),
            ).size !== 1
          )
            throw new Error(`Current-vs-candidate reports differ for ${workload}.`);
        }
        const copyMeasurements = path.join(dir, "read-copy-resources.jsonl");
        process.env.BENCH_ARMS = "copy-baseline,rust";
        process.env.BENCH_WORKLOADS = "bytes-small,bytes-binary,bytes-binaryLimit";
        try {
          run("python3", [
            "-c",
            "import subprocess,sys; f=open(sys.argv[1],'w'); subprocess.run(['python3',sys.argv[2],'3','40'],stdout=f,check=True)",
            copyMeasurements,
            platform.platform === "darwin"
              ? "scripts/experiments/rust-boundaries/resources.py"
              : "scripts/experiments/rust-boundaries/linux-resources.py",
          ]);
        } finally {
          delete process.env.BENCH_ARMS;
          delete process.env.BENCH_WORKLOADS;
        }
        readCopyResources = readFileSync(copyMeasurements, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.arm);
        if (readCopyResources.length !== 18)
          throw new Error("Incomplete byte-copy resource campaign.");
        for (const workload of new Set(readCopyResources.map((row) => row.workload))) {
          if (
            new Set(
              readCopyResources
                .filter((row) => row.workload === workload)
                .map((row) => row.first.resultHash),
            ).size !== 1
          )
            throw new Error(`Byte-copy reports differ for ${workload}.`);
        }
        nativeReadHelper = JSON.parse(readFileSync(capture, "utf8")).verification;
        if (nativeReadHelper?.status !== "passed")
          throw new Error("Installed native helper verification receipt is missing.");
        run("node", ["scripts/experiments/rust-read-helper/bench.mjs", "freeze", "current"]);
        run("node", ["scripts/experiments/rust-read-helper/bench.mjs", "prepare"]);
        const measurements = path.join(dir, "read-helper-resources.jsonl");
        process.env.BENCH_WORKLOADS = "small,unicode,list-large,search-sparse";
        try {
          run("python3", [
            "-c",
            "import subprocess,sys; f=open(sys.argv[1],'w'); subprocess.run(['python3',sys.argv[2],'3','100'],stdout=f,check=True)",
            measurements,
            platform.platform === "darwin"
              ? "scripts/experiments/rust-read-helper/resources.py"
              : "scripts/experiments/rust-read-helper/linux-resources.py",
          ]);
        } finally {
          delete process.env.BENCH_WORKLOADS;
        }
        resourcePairs = readFileSync(measurements, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.arm);
        if (resourcePairs.length !== 24)
          throw new Error("Incomplete paired native-helper resource campaign.");
        for (const workload of new Set(resourcePairs.map((row) => row.workload))) {
          const rows = resourcePairs.filter((row) => row.workload === workload);
          if (
            new Set(rows.map((row) => row.first.resultHash)).size !== 1 ||
            new Set(rows.map((row) => row.first.resultBytes)).size !== 1
          ) {
            throw new Error(`Paired native-helper reports differ for ${workload}.`);
          }
        }
      }
      step("Rust ACP ask_user replay", () =>
        run("python", [
          "apps/native-tui/tests/acp-ask-user.py",
          path.join(source, ".tmp/sea", target, platform.binary),
        ]),
      );
      const metadata = {
        sourceSha: request.sourceSha,
        target,
        archive: { name, sha256: digest(archive) },
        report: readFileSync(path.join(dir, "build-report.json"), "utf8"),
        evidence: readFileSync(path.join(dir, "acceptance-evidence.json"), "utf8"),
        standaloneSize: JSON.parse(readFileSync(path.join(dir, "standalone-size.json"), "utf8")),
        ...(nativeReadHelper === undefined ? {} : { nativeReadHelper }),
        textEstimator,
        tuiLayout,
        ...(nativeLargeReads === undefined ? {} : { nativeLargeReads, largeReadResources }),
        ...(resourcePairs === undefined ? {} : { resourcePairs }),
        ...(readRegressionResources === undefined ? {} : { readRegressionResources }),
        ...(readCopyResources === undefined ? {} : { readCopyResources }),
      };
      const laneInstalled = path.join(source, ".tmp/native-lanes-installed");
      mkdirSync(laneInstalled, { recursive: true });
      run("tar", ["-xf", archive, "-C", laneInstalled]);
      const laneCapture = path.join(dir, "exec-process-lanes.json");
      run(process.execPath, [
        "test/native-exec-process-lanes.mjs",
        "--executable",
        path.join(laneInstalled, `best-agent-${request.version}-${target}`, "bin", platform.binary),
        laneCapture,
      ]);
      metadata.execProcessLanes = JSON.parse(readFileSync(laneCapture, "utf8"));
      const sealed = path.join(output, `${target}.metadata.enc`);
      writeFileSync(sealed, seal(Buffer.from(JSON.stringify(metadata)), key()));
      upload(request, [archive, `${archive}.sha256`, sealed]);
      console.log(
        `${target}: installed native dependencies, Node-free TUI interaction and CPU supervisor checks passed.`,
      );
    } else if (mode === "assemble" || mode === "verify") {
      run("pnpm", [
        "exec",
        "vitest",
        "run",
        "scripts/tests/cli-public-distribution.test.ts",
        "--reporter=dot",
      ]);
      const downloads = path.join(output, "downloads");
      mkdirSync(downloads, { recursive: true });
      gh([
        "release",
        "download",
        request.tag,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--dir",
        downloads,
      ]);
      const accepted = [];
      const standaloneAssets = [];
      for (const platform of cliSeaTargets) {
        const metadata = JSON.parse(
          unseal(readFileSync(path.join(downloads, `${platform.id}.metadata.enc`)), key()),
        );
        const extension = platform.platform === "win32" ? "zip" : "tar.gz";
        const name = `best-agent-${request.version}-${platform.id}.${extension}`;
        if (
          metadata.sourceSha !== request.sourceSha ||
          metadata.target !== platform.id ||
          metadata.archive.name !== name ||
          metadata.archive.sha256 !== digest(path.join(downloads, name))
        )
          throw new Error(`Artifact binding failed for ${platform.id}.`);
        if (
          metadata.execProcessLanes?.status !== "passed" ||
          metadata.execProcessLanes.execCeilingMs !== 120_000 ||
          metadata.execProcessLanes.processDurationMs <= 120_000 ||
          metadata.execProcessLanes.processStarts !== 1 ||
          metadata.execProcessLanes.runningReads < 1
        ) {
          throw new Error(`Missing native exec/process lane evidence for ${platform.id}.`);
        }
        const size = metadata.standaloneSize;
        if (
          size?.target !== platform.id ||
          size.archiveBytes !== statSync(path.join(downloads, name)).size ||
          !(size.baselineArchiveBytes > size.archiveBytes) ||
          size.retainedBytesAndModesIdentical !== true ||
          size.executableBytesAndModesIdentical !== true ||
          size.pairedRenderingOutputs !== 21 ||
          size.malformedSourceUnchanged !== true ||
          (platform.platform === "win32" && size.pairedConptyText !== true)
        )
          throw new Error(`Missing paired standalone size/render evidence for ${platform.id}.`);
        const extracted = path.join(output, platform.id);
        mkdirSync(extracted, { recursive: true });
        if (extension === "zip") run("unzip", ["-q", path.join(downloads, name), "-d", extracted]);
        else run("tar", ["-xzf", path.join(downloads, name), "-C", extracted]);
        const dir = path.join(source, ".tmp/sea", platform.id);
        mkdirSync(dir, { recursive: true });
        const bin = path.join(extracted, name.slice(0, -extension.length - 1), "bin");
        const supervisor = platform.platform === "win32" ? "cpu-supervisor.exe" : "cpu-supervisor";
        copyFileSync(path.join(bin, platform.binary), path.join(dir, platform.binary));
        copyFileSync(path.join(bin, supervisor), path.join(dir, supervisor));
        if (JSON.parse(metadata.report).artifact.workspaceReadHelperBytes > 0) {
          copyFileSync(
            path.join(bin, "workspace-read-helper"),
            path.join(dir, "workspace-read-helper"),
          );
        }
        if (
          mode === "verify" &&
          platform.platform !== "win32" &&
          metadata.nativeReadHelper?.status !== "passed"
        ) {
          throw new Error(`Missing native helper execution evidence for ${platform.id}.`);
        }
        if (
          mode === "verify" &&
          platform.platform !== "win32" &&
          (!Array.isArray(metadata.resourcePairs) || metadata.resourcePairs.length !== 24)
        ) {
          throw new Error(`Missing paired native resource evidence for ${platform.id}.`);
        }
        if (
          mode === "verify" &&
          (metadata.textEstimator?.status !== "passed" ||
            metadata.textEstimator.semantics?.cases !== 2556 ||
            metadata.textEstimator.semantics.rawAndProjectionExact !== true ||
            metadata.textEstimator.rows?.length !== 12)
        )
          throw new Error(`Missing text-estimator boundary evidence for ${platform.id}.`);
        if (
          metadata.tuiLayout?.results?.length !== 18 ||
          metadata.tuiLayout.environment.currentDigestSha256 !==
            digest(path.join(source, "packages/render-core/src/ui/chat/row-identity.ts")) ||
          metadata.tuiLayout.environment.currentLayoutSha256 !==
            digest(path.join(source, "packages/render-core/src/ui/chat/layout-model.ts"))
        )
          throw new Error(`Missing exact-source TUI layout evidence for ${platform.id}.`);
        for (const workload of ["ascii", "unicode", "wrapped"]) {
          const rows = metadata.tuiLayout.results.filter((row) => row.workload === workload);
          if (
            rows.length !== 6 ||
            new Set(rows.map((row) => `${row.arm}:${row.round}`)).size !== 6 ||
            new Set(rows.map((row) => row.outputSha256)).size !== 1
          )
            throw new Error(`TUI layout output mismatch for ${platform.id}/${workload}.`);
        }
        if (
          mode === "verify" &&
          platform.platform !== "win32" &&
          (metadata.nativeLargeReads?.installed?.status !== "passed" ||
            metadata.nativeLargeReads.installed.terminalSnapshotExact !== true ||
            metadata.nativeLargeReads.installed.nativeObservedAtRequests?.join(",") !== "2,3" ||
            metadata.nativeLargeReads.bridge?.status !== "passed" ||
            metadata.nativeLargeReads.bridge.reopenedRawStoreExact !== true ||
            metadata.largeReadResources?.length !== 24 ||
            metadata.readRegressionResources?.length !== 24 ||
            metadata.readCopyResources?.length !== 18)
        )
          throw new Error(`Missing large-read boundary evidence for ${platform.id}.`);
        appendFileSync(
          log,
          `TUI_LAYOUT_RECEIPT ${JSON.stringify({ ...metadata.tuiLayout, target: platform.id })}\n`,
        );
        writeFileSync(path.join(dir, "build-report.json"), metadata.report);
        writeFileSync(path.join(dir, "acceptance-evidence.json"), metadata.evidence);
        standaloneAssets.push(name, `${name}.sha256`);
        accepted.push({
          target: platform.id,
          standaloneSha256: metadata.archive.sha256,
          nodeAbsent: true,
          unusableNode: true,
          nativeDependencySmoke: true,
          standaloneSize: metadata.standaloneSize,
          interactiveTui: true,
          cpuSupervisor: true,
          textEstimator: metadata.textEstimator,
          tuiLayout: { pairedCases: metadata.tuiLayout.results.length, exactRows: true },
          ...(metadata.nativeLargeReads === undefined
            ? {}
            : {
                nativeLargeReads: metadata.nativeLargeReads,
                readRegressionResources: metadata.readRegressionResources,
                readCopyResources: metadata.readCopyResources,
                largeReadResources: metadata.largeReadResources.map((row) => ({
                  workload: row.workload,
                  arm: row.arm,
                  round: row.round,
                  iterations: row.iterations,
                  firstHash: row.first.resultHash,
                  p50Ms: row.p50Ms,
                  p95Ms: row.p95Ms,
                  treeCpuMs: row.treeCpuMs,
                  treeRssPeak: row.treeRssPeak,
                  ...(row.treePssPeak === undefined
                    ? { treeFootprintPeak: row.treeFootprintPeak }
                    : { treePssPeak: row.treePssPeak }),
                })),
              }),
          ...(metadata.nativeReadHelper === undefined
            ? {}
            : { nativeReadHelper: metadata.nativeReadHelper }),
          ...(metadata.resourcePairs === undefined
            ? {}
            : {
                resources: metadata.resourcePairs.map((row) => ({
                  workload: row.workload,
                  arm: row.arm,
                  round: row.round,
                  iterations: row.iterations,
                  p50Ms: row.p50Ms,
                  p95Ms: row.p95Ms,
                  treeCpuMs: row.treeCpuMs,
                  treeRssPeak: row.treeRssPeak,
                  ...(row.unavailableChildSamples === undefined
                    ? {}
                    : { unavailableChildSamples: row.unavailableChildSamples }),
                  ...(row.treePssPeak === undefined
                    ? { treeFootprintPeak: row.treeFootprintPeak }
                    : { treePssPeak: row.treePssPeak }),
                })),
              }),
        });
      }
      run("pnpm", [
        "release:cli",
        "--artifact-root",
        ".tmp/sea",
        "--tag",
        "beta",
        mode === "verify" ? "--verify-only" : "--dry-run",
      ]);
      const stage = path.join(source, ".tmp/npm/release-stage");
      for (const id of [...cliSeaTargets.map((item) => item.id), "cli"])
        run("pnpm", ["pack", "--pack-destination", output], path.join(stage, id));
      const files = readdirSync(output)
        .filter((name) => name.endsWith(".tgz"))
        .map((name) => path.join(output, name));
      if (files.length !== 7) throw new Error("Expected exactly seven npm tarballs.");
      const summary = path.join(output, "acceptance.json");
      writeFileSync(
        summary,
        `${JSON.stringify({ version: request.version, sourceSha: request.sourceSha, ...(process.env.VERIFIER_SOURCE_SHA ? { verifierSourceSha: process.env.VERIFIER_SOURCE_SHA } : {}), npmPublished: false, targets: accepted }, null, 2)}\n`,
      );
      const sums = path.join(output, "SHA256SUMS");
      const archives = readdirSync(downloads)
        .filter((name) => name.endsWith(".tar.gz") || name.endsWith(".zip"))
        .map((name) => path.join(downloads, name));
      writeFileSync(
        sums,
        [...files, ...archives, summary]
          .map((file) => `${digest(file)}  ${path.basename(file)}`)
          .join("\n") + "\n",
      );
      upload(request, [...files, summary, sums]);
      for (const name of readdirSync(downloads).filter((name) => name.endsWith(".enc")))
        gh([
          "release",
          "delete-asset",
          request.tag,
          name,
          "--repo",
          process.env.GITHUB_REPOSITORY,
          "--yes",
        ]);
      const expectedAssets = [
        ...standaloneAssets,
        ...files.map((file) => path.basename(file)),
        path.basename(summary),
        path.basename(sums),
      ].sort();
      const actualAssets = JSON.parse(
        gh([
          "release",
          "view",
          request.tag,
          "--repo",
          process.env.GITHUB_REPOSITORY,
          "--json",
          "assets",
        ]),
      )
        .assets.map((asset) => asset.name)
        .sort();
      if (JSON.stringify(actualAssets) !== JSON.stringify(expectedAssets)) {
        appendFileSync(log, `${JSON.stringify({ expectedAssets, actualAssets })}\n`);
        throw new Error(
          "Release asset set does not match the distribution; diagnostics are encrypted.",
        );
      }
      if (mode === "verify") {
        console.log(
          `Six-platform candidate verified; Release remains draft and npm publication is disabled: ${request.tag}`,
        );
        return;
      }
      gh([
        "release",
        "edit",
        request.tag,
        "--repo",
        process.env.GITHUB_REPOSITORY,
        "--draft=false",
        "--notes",
        `All six matching runners passed native installed dependency checks, Node-free and unusable-Node PTY/ConPTY TUI interaction, and CPU supervisor checks. Source commit: ${request.sourceSha}. Seven npm tarballs are provided for download; nothing was published to the npm registry.`,
      ]);
      published = true;
      console.log(
        `Distribution ready: https://github.com/${process.env.GITHUB_REPOSITORY}/releases/tag/${request.tag}`,
      );
    } else throw new Error("Unknown distribution command.");
  } catch (error) {
    appendFileSync(log, `${error.stack}\n`);
    throw error;
  } finally {
    if (mode === "build") {
      const laneRaw = path.join(source, ".tmp/sea", target, "exec-process-lanes.json.raw.json");
      if (existsSync(laneRaw)) {
        appendFileSync(log, "\nNative exec/process request and source evidence\n");
        appendFileSync(log, readFileSync(laneRaw));
      }
      const smokes = path.join(source, ".tmp/sea", target, "standalone-smoke");
      if (existsSync(smokes)) {
        const directories = [
          smokes,
          ...readdirSync(smokes, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && /^(?:no-node|old-node)-/.test(entry.name))
            .map((entry) => path.join(smokes, entry.name)),
        ];
        for (const directory of directories)
          for (const name of [
            "terminal.ansi",
            "requests.json",
            "receipt.json",
            "results.json",
            "summary.json",
          ]) {
            const file = path.join(directory, name);
            if (existsSync(file)) {
              appendFileSync(log, `\n${path.relative(smokes, file)}\n`);
              appendFileSync(log, readFileSync(file));
            }
          }
      }
    }
    const diagnostics = path.join(
      output,
      `${
        mode === "build" || mode === "checkout"
          ? target
          : mode === "gate"
            ? "source-gate"
            : "assemble"
      }.log.enc`,
    );
    if (existsSync(log)) {
      writeFileSync(diagnostics, seal(readFileSync(log), key()));
      // Successful assembly has already published its allowlisted assets.
      if (!published) {
        try {
          upload(request, [diagnostics]);
          const asset = path.basename(diagnostics);
          console.error(`Encrypted diagnostics: ${request.tag}/${asset}`);
          console.error(
            `Decrypt: gh release download ${request.tag} --repo ${process.env.GITHUB_REPOSITORY} -p ${asset} -D <dir>, then BUILD_ENCRYPTION_KEY=<key> node build.mjs decrypt <dir>/${asset} <dir>/diagnostics.log`,
          );
        } catch {
          console.error("Encrypted diagnostic upload failed; inspect this runner before retrying.");
        }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    const section = lastSectionLabel();
    if (section) console.error(`Last acceptance section: ${section}`);
    process.exitCode = 1;
  });
}
